/**
 * Codex App Server Client — drives Codex via the v2 JSON-RPC protocol
 * (`codex app-server`), replacing the legacy MCP-based CodexMcpClient.
 *
 * Protocol: JSON-RPC 2.0 over stdio (newline-delimited JSON).
 * Reference: codex-rs/app-server/README.md in the openai/codex repo.
 *
 * WARNING: @openai/codex-sdk (v0.118.0) exists but only wraps `codex exec`
 * (non-interactive, fire-and-forget). It has NO support for `app-server`,
 * interactive approvals, or bidirectional JSON-RPC. We need app-server for
 * mobile approval routing (exec:request, patch:request, mcp:call), which is
 * why this client is hand-rolled. Re-evaluate if the SDK ever adds an
 * app-server wrapper or approval callbacks. See docs/plans/codex-app-server-migration.md.
 */

import type { CodexRuntime, Launch } from '../native/codexRuntime';
import type { ChildProcess } from 'node:child_process';
import { spawn as crossSpawn } from 'cross-spawn';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import { logger } from '@/ui/logger';
import type {
    NewConversationResponse,
    ResumeConversationResponse,
    InterruptConversationParams,
    SteerConversationParams,
    SteerConversationResponse,
    ReviewDecision,
    EventMsg,
    ThreadGoalSetResponse,
    ThreadGoalClearResponse,
    ForkConversationResponse,
    ReadConversationResponse,
    RollbackConversationResponse,
    InjectItemsResponse,
    Thread,
    CodexModel,
    ModelListResponse,
} from './codexAppServerTypes';
import type { SandboxConfig } from '@/persistence';
import { initializeSandbox, wrapForMcpTransport } from '@/sandbox/manager';
import packageJson from '../../package.json';
import { rememberBoundedTurnId } from './boundedTurnSet';
import { resolveCodexPendingTurnLifecycle } from './codexPendingTurnResolutionLifecycle';
import { resolveCodexPendingTurn } from './codexPendingTurnCompletion';
import { extractCodexTurnId } from './codexNotificationRouting';
import { parseCodexLegacyNotification } from './codexLegacyNotification';
import { buildTurnStartParams, type TurnStartOptions } from './turnStartParams';
import type { CodexRawFileChanges } from './codexRawItemRouting';
import {
    type ThreadRequestOptions,
    buildForkThreadParams,
    buildResumeThreadParams,
    buildStartThreadParams,
} from './threadRequestParams';
import { fetchAllCodexModels } from './modelListPagination';
import { handleCodexServerRequestLifecycle } from './codexServerRequestLifecycle';
import type { ThreadGoalSetOptions } from './goalParamsBuilder';
import {
    clearCodexThreadGoal,
    injectCodexItems,
    readCodexThread,
    rollbackCodexThread,
    setCodexThreadGoal,
} from './codexThreadOperations';
import { dispatchCodexResponse } from './codexResponseDispatch';
import { type PendingCodexRequest } from './codexResponseResolution';
import { terminateCodexProcess } from './codexProcessTermination';
import { reportCodexProcessFailure } from './codexProcessFailure';
import { dispatchCodexNotification } from './codexNotificationDispatch';
import { routeCodexInboundTransportLine } from './codexInboundTransportLifecycle';
import { buildCodexProcessEnvironment } from './codexProcessEnvironment';
import { rejectPendingCodexRequests } from './codexPendingRequestCleanup';
import { emitCodexRawTurnCompletion } from './codexRawTurnCompletion';
import { runCodexSendTurnAndWait } from './codexSendTurnAndWait';
import { waitForCodexTurnCompletion } from './codexTurnCompletionWait';
import { handleCodexNotificationLifecycle } from './codexNotificationLifecycle';
import { reconcileDisconnectedCodexTurns } from './codexDisconnectedTurnReconciliation';
import { reconnectAndResumeCodexThread } from './codexReconnectAndResume';
import { abortCodexTurnWithFallback } from './codexAbortTurnFallback';
import { interruptCodexTurn } from './codexInterruptTurn';
import { steerCodexActiveTurn } from './codexSteerActiveTurn';
import { sendCodexTurn } from './codexSendTurn';
import { resolveCodexApproval } from './codexApprovalHandler';
import { dispatchCodexRequest } from './codexRequestDispatch';
import { clearCodexThreadState } from './codexThreadStateReset';
import { runCodexDisconnectLifecycle } from './codexDisconnectLifecycle';
import { attachCodexProcessLifecycle } from './codexProcessLifecycle';
import {
    cancelPendingApprovalResponses,
    createPendingApprovalResponder,
} from './codexApprovalLifecycle';
import type { TurnCompletionResult } from './codexTurnCompletionWaiter';
import type { CodexThreadDefaults } from './codexThreadDefaults';
import {
    applyCodexForkedThread,
    applyCodexResumedThread,
    applyCodexStartedThread,
} from './codexThreadLifecycle';
import { codexDirectory } from '../native/catalog';
import { initializeCodexAppServer } from './codexInitializeHandshake';
import { spawnCodexAppServerProcess } from './codexProcessSpawn';
import { readCodexCliVersion } from './codexRuntimeCapabilities';
import { getCodexCapabilities } from './codexCapabilities';
import { nativeHistory } from './nativeHistory';
import type { ApprovalHandler } from './codexApprovalTypes';
export type { ApprovalHandler } from './codexApprovalTypes';

export class CodexAppServerClient {
    private process: ChildProcess | null = null;
    private readline: ReadlineInterface | null = null;
    private nextId = 1;
    private pending = new Map<number, PendingCodexRequest>();
    private processEpoch = 0;
    private connected = false;
    private opening?: { controller: AbortController; promise: Promise<void> };
    private closing?: Promise<void>;
    supportsRollback = false;
    private sandboxConfig?: SandboxConfig;
    private sandboxCleanup: (() => Promise<void>) | null = null;
    public sandboxEnabled = false;

    runtime?: CodexRuntime;

    private openRuntime() {
        const threadId = this._threadId;
        const epoch = this.processEpoch;
        if (!threadId || !this.runtime) return;
        void this.runtime.open(threadId, (method, params) => {
            if (!this.connected || threadId !== this._threadId || epoch !== this.processEpoch) {
                throw new Error('Codex runtime changed');
            }
            return this.request(method,params,8000);
        }).catch(error => logger.debug('[Codex] Runtime discovery unavailable',error));
    }

    // Session state
    private _threadId: string | null = null;
    private _turnId: string | null = null;
    private threadDefaults: CodexThreadDefaults | null = null;

    // Turn completion tracking for the currently active sendTurnAndWait call.
    // A completion event only resolves once we have seen task_started for this turn.
    private pendingTurnCompletion: {
        resolve: (result: TurnCompletionResult) => void;
        turnId: string | null;
    } | null = null;
    private automaticTurn?: Promise<void>;
    async waitForAutomaticTurns() {
        while (this.automaticTurn) await this.automaticTurn;
    }

    private pendingApprovalResponses = new Map<number | string, () => void>();
    private approvalCalls = new Map<number | string, string>();
    onRequestResolved?: (callId: string) => void;
    private checkingTerminal?: { timer: NodeJS.Timeout };
    private automaticWatchdog?: NodeJS.Timeout;

    // Tracks in-flight interruptTurn() RPCs so sendTurnAndWait can wait for them
    // before starting a new turn (prevents stale turn/interrupt from aborting the next turn).
    private pendingInterrupt: Promise<void> | null = null;
    private notificationProtocol: 'unknown' | 'legacy' | 'raw' = 'unknown';
    private completedTurnIds = new Set<string>();
    private disconnectedTurnIds = new Set<string>();
    private recoveredTurnIds = new Set<string>();
    private static readonly MAX_COMPLETED_TURN_IDS = 1024;
    private rawFileChangesByItemId = new Map<string, CodexRawFileChanges>();

    // Handlers set by the consumer (runCodex.ts)
    private eventHandler: ((msg: EventMsg) => void) | null = null;
    formHandler?: (callId: string, params: Record<string, unknown>) => Promise<unknown>;
    userInputHandler?: (callId: string, questions: unknown) => Promise<unknown>;
    private approvalHandler: ApprovalHandler | null = null;
    private fatalErrorHandler: ((error: Error) => void) | null = null;
    private processFailureReportedEpoch: number | null = null;
    private intentionalDisconnectEpoch: number | null = null;
    private runtimeOptions: {
        cwd?: string;
        environmentVariables?: Record<string, string>;
    };

    constructor(sandboxConfig?: SandboxConfig, runtimeOptions: {
        cwd?: string;
        environmentVariables?: Record<string, string>;
    } = {}) {
        this.sandboxConfig = sandboxConfig;
        this.runtimeOptions = runtimeOptions;
    }

    get threadId(): string | null {
        return this._threadId;
    }

    get turnId(): string | null {
        return this._turnId;
    }

    private goalActionsAvailable = false;

    supportsGoalActions(): boolean {
        return this.goalActionsAvailable;
    }

    setEventHandler(handler: (msg: EventMsg) => void): void {
        this.eventHandler = handler;
    }

    /**
     * Receive an unrecoverable app-server process failure, including exits
     * while the client is idle (when no pending JSON-RPC request can surface
     * the failure to the runner).
     */
    setFatalErrorHandler(handler: (error: Error) => void): void {
        this.fatalErrorHandler = handler;
    }

    setApprovalHandler(handler: ApprovalHandler): void {
        this.approvalHandler = handler;
    }

    private reportProcessFailure(proc: ChildProcess, epoch: number, error: Error): void {
        reportCodexProcessFailure({
            currentProcess: this.process,
            process: proc,
            currentEpoch: this.processEpoch,
            epoch,
            intentionalDisconnectEpoch: this.intentionalDisconnectEpoch,
            processFailureReportedEpoch: this.processFailureReportedEpoch,
            error,
            markReported: () => {
                this.runtime?.reset();
                this.processFailureReportedEpoch = epoch;
                this.connected = false;
            },
            rejectPending: (failureEpoch, failureError) => {
                rejectPendingCodexRequests(this.pending, failureEpoch, () => failureError);
            },
            resolvePendingTurn: (aborted, reason) => this.resolvePendingTurn(aborted, reason),
            onFatalError: (failureError) => this.fatalErrorHandler?.(failureError),
            onFatalErrorFailure: (handlerError) => logger.debug(
                '[CodexAppServer] Fatal error handler failed:',
                handlerError,
            ),
        });
    }

    private rememberCompletedTurnId(turnId: string): void {
        rememberBoundedTurnId(this.completedTurnIds, turnId, CodexAppServerClient.MAX_COMPLETED_TURN_IDS);
    }

    private emitRawTurnCompletion(
        turnId: string | null,
        status: string | null,
        error: unknown,
        source: string,
    ): void {
        emitCodexRawTurnCompletion({
            turnId,
            status,
            error,
            source,
            tryResolvePendingTurn: (aborted, resolvedTurnId, completionSource) => this.tryResolvePendingTurn(
                aborted,
                resolvedTurnId,
                completionSource,
            ),
            clearTurn: () => { this._turnId = null; },
            hasCompletedTurn: (completedTurnId) => this.completedTurnIds.has(completedTurnId),
            rememberCompletedTurn: (completedTurnId) => this.rememberCompletedTurnId(completedTurnId),
            emit: (event) => this.eventHandler?.(event),
        });
    }

    // ─── Lifecycle ──────────────────────────────────────────────

    connect(): Promise<void> {
        if (this.opening) return this.opening.promise;
        if (this.connected && !this.closing) return Promise.resolve();
        const controller = new AbortController();
        const promise = this.openProcess(controller.signal).finally(() => {
            if (this.opening?.controller === controller) this.opening = undefined;
        });
        this.opening = { controller, promise };
        return promise;
    }

    private async openProcess(signal: AbortSignal): Promise<void> {
        if (this.closing) await this.closing;
        signal.throwIfAborted();
        const capabilities = getCodexCapabilities((await readCodexCliVersion()) ?? '');
        signal.throwIfAborted();
        this.goalActionsAvailable = capabilities.goalActions;
        if (!capabilities.appServer) {
            throw new Error(
                'Codex CLI is not installed\n\n' +
                'Please install Codex CLI using one of these methods:\n\n' +
                'Option 1 - npm (recommended):\n  npm install -g @openai/codex\n\n' +
                'Option 2 - Homebrew (macOS):\n  brew install --cask codex\n\n' +
                'Alternatively, use Claude Code:\n  agenthub claude',
            );
        }

        let command = 'codex';
        let args = ['app-server', '--listen', 'stdio://'];
        this.sandboxEnabled = false;

        if (this.sandboxConfig?.enabled && process.platform !== 'win32') {
            let cleanup: (() => Promise<void>) | null = null;
            try {
                cleanup = await initializeSandbox(this.sandboxConfig, this.runtimeOptions.cwd ?? process.cwd());
                signal.throwIfAborted();
                const wrapped = await wrapForMcpTransport('codex', ['app-server', '--listen', 'stdio://']);
                signal.throwIfAborted();
                this.sandboxCleanup = cleanup;
                command = wrapped.command;
                args = wrapped.args;
                this.sandboxEnabled = true;
                logger.info(`[CodexAppServer] Sandbox enabled`);
            } catch (error) {
                await cleanup?.();
                signal.throwIfAborted();
                logger.warn('[CodexAppServer] Failed to initialize sandbox; continuing without.', error);
                this.sandboxCleanup = null;
            }
        }

        const env = buildCodexProcessEnvironment({
            base: process.env,
            overrides: this.runtimeOptions.environmentVariables,
            sandboxEnabled: this.sandboxEnabled,
        });

        logger.debug(`[CodexAppServer] Spawning: ${command} ${args.join(' ')}`);

        const epoch = ++this.processEpoch;
        this.processFailureReportedEpoch = null;
        this.intentionalDisconnectEpoch = null;
        // Use cross-spawn so npm-installed wrappers (codex.cmd / codex.ps1) resolve on Windows.
        // Native child_process.spawn fails with ENOENT for .cmd shims (issues #980, #1016).
        const proc = spawnCodexAppServerProcess({
            command,
            args,
            env,
            cwd: this.runtimeOptions.cwd,
            spawnProcess: (spawnCommand, spawnArgs, options) => crossSpawn(spawnCommand, spawnArgs, options),
        });
        this.process = proc;

        this.readline = attachCodexProcessLifecycle({
            proc,
            epoch,
            isCurrent: () => this.process === proc && this.processEpoch === epoch,
            createReadline: (stdout) => createInterface({ input: stdout as NodeJS.ReadableStream }),
            onProcessError: (error) => {
                logger.debug('[CodexAppServer] Process error:', error);
                this.reportProcessFailure(
                    proc,
                    epoch,
                    error instanceof Error ? error : new Error(String(error)),
                );
            },
            onProcessExit: (code, signal) => {
                logger.debug(`[CodexAppServer] Process exited: code=${code} signal=${signal}`);
                this.reportProcessFailure(
                    proc,
                    epoch,
                    new Error(`Codex process exited (code=${code}, signal=${signal ?? 'none'})`),
                );
            },
            onStaleExit: () => logger.debug('[CodexAppServer] Ignoring stale process exit'),
            onStderr: (text) => logger.debug(`[CodexAppServer:stderr] ${text}`),
            onLine: (line, sourceEpoch) => this.handleLine(line, sourceEpoch),
        });

        try {
            await initializeCodexAppServer({
                version: packageJson.version,
                request: async (method, params) => {
                    const result = await this.request(method, params) as { userAgent?: string };
                    signal.throwIfAborted();
                    this.supportsRollback = /\/0\.144\.1(?:\s|$)/.test(result?.userAgent ?? '');
                    return result;
                },
                notify: (method) => { signal.throwIfAborted(); this.notify(method); },
                setConnected: () => { this.connected = true; },
                logConnected: () => logger.debug('[CodexAppServer] Connected and initialized'),
            });
        } catch (error) {
            if (!signal.aborted && this.process === proc) await this.disconnectInternal();
            throw error;
        }
    }

    private disconnectInternal(opts?: { preserveThreadState?: boolean }): Promise<void> {
        this.opening?.controller.abort();
        this.opening = undefined;
        if (this.closing) return this.closing;
        const closing = this.finishDisconnect(opts).finally(() => {
            if (this.closing === closing) this.closing = undefined;
        });
        this.closing = closing;
        return closing;
    }

    private async finishDisconnect(opts?: { preserveThreadState?: boolean }): Promise<void> {
        if (!this.connected && !this.process && !this.sandboxCleanup) return;
        this.runtime?.reset();

        const proc = this.process;
        const pid = proc?.pid;
        const epoch = this.processEpoch;
        const pendingTurnId = this.pendingTurnCompletion?.turnId ?? this._turnId;
        logger.debug(`[CodexAppServer] Disconnecting; pid=${pid ?? 'none'}`);
        this.intentionalDisconnectEpoch = epoch;

        const readline = this.readline;
        await runCodexDisconnectLifecycle({
            preserveThreadState: opts?.preserveThreadState,
            proc,
            readline,
            pid,
            epoch,
            pendingTurnId,
            disconnectedTurnIds: this.disconnectedTurnIds,
            pending: this.pending,
            sandboxCleanup: this.sandboxCleanup,
            terminateProcess: () => terminateCodexProcess({ readline, proc, pid }),
            setReadline: (value) => { this.readline = value; },
            setProcess: (value) => { this.process = value; },
            setConnected: (value) => { this.connected = value; },
            setSandboxCleanup: (value) => { this.sandboxCleanup = value; },
            setSandboxEnabled: (value) => { this.sandboxEnabled = value; },
            setTurnId: (turnId) => { this._turnId = turnId; },
            setNotificationProtocol: (protocol) => { this.notificationProtocol = protocol; },
            clearThreadState: () => {
                this._threadId = null;
                this.threadDefaults = null;
            },
            resolvePendingTurn: (aborted, reason) => this.resolvePendingTurn(aborted, reason),
        });

        logger.debug('[CodexAppServer] Disconnected');
    }

    async disconnect(): Promise<void> {
        await this.disconnectInternal();
    }

    async listDirectory() {
        return codexDirectory((method, params) => this.request(method, params, 4000));
    }

    async listModels(opts: { includeHidden?: boolean } = {}): Promise<CodexModel[]> {
        return fetchAllCodexModels({
            includeHidden: opts.includeHidden ?? false,
            fetchPage: async (params) => this.request('model/list', params) as Promise<ModelListResponse>,
        });
    }

    // ─── Thread management ──────────────────────────────────────

    async startThread(opts: ThreadRequestOptions): Promise<{ threadId: string; model: string }> {
        const params = buildStartThreadParams(opts, process.cwd());

        const result = await this.request('thread/start', params) as NewConversationResponse;
        const projected = applyCodexStartedThread({
            result,
            options: opts,
            setThreadId: (threadId) => { this._threadId = threadId; },
            setTurnId: (turnId) => { this._turnId = turnId; },
            setDefaults: (defaults) => { this.threadDefaults = defaults; },
        });
        this.openRuntime();
        logger.debug('[CodexAppServer] Thread started:', this._threadId);
        return projected;
    }

    async resumeThread(opts?: ThreadRequestOptions & { threadId?: string }): Promise<{ threadId: string; model: string }> {
        const threadId = opts?.threadId ?? this._threadId;
        if (!threadId) {
            throw new Error('No thread available to resume.');
        }

        const defaults = this.threadDefaults ?? {};
        const params = buildResumeThreadParams(threadId, opts ?? {}, defaults, process.cwd());

        const result = await this.request('thread/resume', params) as ResumeConversationResponse;
        if (result.thread?.id !== threadId) throw new Error('Resumed Codex thread ID mismatch');
        const projected = applyCodexResumedThread({
            result,
            options: opts ?? {},
            existingDefaults: defaults,
            setThreadId: (nextThreadId) => { this._threadId = nextThreadId; },
            setTurnId: (turnId) => { this._turnId = turnId; },
            setDefaults: (nextDefaults) => { this.threadDefaults = nextDefaults; },
        });
        this.openRuntime();
        logger.debug('[CodexAppServer] Thread resumed:', this._threadId);
        return projected;
    }

    async forkThread(opts: ThreadRequestOptions & { threadId: string; lastTurnId?: string }): Promise<{ threadId: string; model: string; thread: Thread }> {
        const defaults = this.threadDefaults ?? {};
        const params = buildForkThreadParams(opts.threadId, opts, defaults, process.cwd());

        const result = await this.request('thread/fork', opts.lastTurnId ? {...params, lastTurnId: opts.lastTurnId} : params) as ForkConversationResponse;
        const projected = applyCodexForkedThread({
            result,
            options: opts,
            existingDefaults: defaults,
            setThreadId: (nextThreadId) => { this._threadId = nextThreadId; },
            setTurnId: (turnId) => { this._turnId = turnId; },
            setDefaults: (nextDefaults) => { this.threadDefaults = nextDefaults; },
        });
        this.openRuntime();
        logger.debug('[CodexAppServer] Thread forked:', opts.threadId, '->', this._threadId);
        return projected;
    }

    async readThread(opts: {
        threadId: string;
        includeTurns?: boolean;
        targetTurnId?: string;
        throughTurnId?: string;
    }): Promise<ReadConversationResponse> {
        if (opts.includeTurns !== false) {
            const epoch = this.processEpoch;
            const thread = await nativeHistory((method, params) => {
                if (epoch !== this.processEpoch) throw new Error('Codex history interrupted');
                return this.request(method, params);
            }, opts.threadId, opts.targetTurnId, opts.throughTurnId);
            return { thread };
        }
        return readCodexThread({
            ...opts,
            request: (method, params) => this.request(method, params),
        });
    }

    async rollbackThread(opts: {
        threadId: string;
        numTurns: number;
    }): Promise<RollbackConversationResponse> {
        return rollbackCodexThread({
            ...opts,
            request: (method, params) => this.request(method, params),
        });
    }

    async injectItems(opts: {
        threadId: string;
        items: unknown[];
    }): Promise<InjectItemsResponse> {
        return injectCodexItems({
            ...opts,
            request: (method, params) => this.request(method, params),
        });
    }

    async reconnectAndResumeThread(): Promise<boolean> {
        return reconnectAndResumeCodexThread({
            threadId: this._threadId,
            clearRecoveredTurns: () => this.recoveredTurnIds.clear(),
            disconnect: (preserveThreadState) => this.disconnectInternal({ preserveThreadState }),
            connect: () => this.connect(),
            resume: (threadId) => this.resumeThread({ threadId }).then(() => undefined),
            reconcile: (threadId) => this.reconcileDisconnectedTurns(threadId),
            clearThreadState: () => {
                this._threadId = null;
                this.threadDefaults = null;
            },
            onResumeFailure: (error) => logger.warn('[CodexAppServer] Failed to resume thread after reconnect', error),
        });
    }

    /**
     * Recover a turn that may have completed while the app-server transport was
     * down. `thread/read` is the durable source of truth; live notifications are
     * not guaranteed to be replayed after a process restart.
     */
    private async reconcileDisconnectedTurns(threadId: string): Promise<void> {
        await reconcileDisconnectedCodexTurns({
            threadId,
            disconnectedTurnIds: this.disconnectedTurnIds,
            completedTurnIds: this.completedTurnIds,
            readThread: async (id) => {
                const targetTurnId = this.disconnectedTurnIds.size === 1 ? [...this.disconnectedTurnIds][0] : undefined;
                const response = await this.readThread({ threadId: id, includeTurns: true, targetTurnId });
                return { thread: response.thread };
            },
            emitEvent: (event) => this.eventHandler?.(event),
            markRecoveredTurnId: (turnId) => this.recoveredTurnIds.add(turnId),
            rememberCompletedTurnId: (turnId) => {
                this.rememberCompletedTurnId(turnId);
            },
            onError: (error) => {
                // Older app-server versions may not support thread/read. Keep the
                // existing abort fallback and leave the turn pending for a future
                // reconnect attempt.
                logger.warn('[CodexAppServer] Failed to reconcile turns after reconnect', error);
            },
        });
    }

    async setGoal(opts: ThreadGoalSetOptions): Promise<ThreadGoalSetResponse> {
        return setCodexThreadGoal({
            ...opts,
            request: (method, params) => this.request(method, params),
        });
    }

    async clearGoal(opts: {
        threadId: string;
    }): Promise<ThreadGoalClearResponse> {
        return clearCodexThreadGoal({
            ...opts,
            request: (method, params) => this.request(method, params),
        });
    }

    // ─── Turn management ────────────────────────────────────────

    /** Default grace period after interrupt before forcing a restart (ms). */
    private static readonly ABORT_GRACE_MS = 3_000;

    private hasPendingTurnCompletion(): boolean {
        return this.pendingTurnCompletion !== null;
    }

    private resolvePendingTurn(aborted: boolean, reason?: TurnCompletionResult['reason']): void {
        resolveCodexPendingTurn({
            pending: this.pendingTurnCompletion,
            aborted,
            reason,
            cancelApprovals: () => this.cancelPendingApprovals(),
            clearPending: () => {
                this.pendingTurnCompletion = null;
                clearTimeout(this.automaticWatchdog);
                clearTimeout(this.checkingTerminal?.timer);
                this.checkingTerminal = undefined;
            },
        });
    }

    private markPendingTurnStarted(turnId?: string | null): void {
        if (!this.pendingTurnCompletion && turnId && this.runtime && this._threadId) {
            // Native queue and goal continuation can start a turn without a
            // turn/start request. Give it the same interrupt and terminal fence.
            this.automaticTurn = new Promise<void>(done => {
                this.pendingTurnCompletion = {turnId,resolve:()=>{
                    this.automaticTurn = undefined;
                    if (this.runtime?.state?.notice === '自动轮次仍在核对，暂缓下一条输入。') {
                        this.runtime.patch({ notice: undefined, retryAt: undefined });
                    }
                    done();
                }};
            });
            const owner = this.pendingTurnCompletion;
            this.automaticWatchdog = setTimeout(() => {
                if (owner === this.pendingTurnCompletion) this.verifyTerminal(turnId);
            }, 30000);
            this.automaticWatchdog.unref();
        }
        if (!this.pendingTurnCompletion) return;
        if (turnId) {
            this.pendingTurnCompletion.turnId = turnId;
        }
    }

    private tryResolvePendingTurn(aborted: boolean, turnId: string | null, source: string): void {
        const pending = this.pendingTurnCompletion;
        resolveCodexPendingTurnLifecycle({
            pendingTurnId: pending?.turnId,
            notificationTurnId: turnId,
            aborted,
            source,
            resolve: (nextAborted, reason) => this.resolvePendingTurn(nextAborted, reason),
            logStale: (staleSource, notificationTurnId, pendingTurnId) => logger.debug(
                `[CodexAppServer] Ignoring ${staleSource} for turn ${notificationTurnId}; awaiting ${pendingTurnId}`,
            ),
        });
    }

    private async waitForTurnCompletion(timeoutMs: number): Promise<boolean> {
        return waitForCodexTurnCompletion({
            hasPending: () => this.hasPendingTurnCompletion(),
            timeoutMs,
        });
    }

    /**
     * Request turn interruption and optionally force-restart the app-server if
     * the turn does not settle within a short grace period.
     */
    async abortTurnWithFallback(opts?: {
        gracePeriodMs?: number;
        forceRestartOnTimeout?: boolean;
    }): Promise<{ hadActiveTurn: boolean; aborted: boolean; forcedRestart: boolean; resumedThread: boolean }> {
        return abortCodexTurnWithFallback({
            hasActiveTurn: () => this.hasPendingTurnCompletion(),
            interrupt: () => this.interruptTurn(),
            waitForCompletion: (gracePeriodMs) => this.waitForTurnCompletion(gracePeriodMs),
            defaultGracePeriodMs: CodexAppServerClient.ABORT_GRACE_MS,
            gracePeriodMs: opts?.gracePeriodMs,
            forceRestartOnTimeout: opts?.forceRestartOnTimeout,
            getPendingTurnId: () => this.pendingTurnCompletion?.turnId ?? this._turnId,
            reconnectAndResumeThread: () => this.reconnectAndResumeThread(),
            isRecoveredTurn: (turnId) => this.recoveredTurnIds.has(turnId),
            emitEvent: (event) => this.eventHandler?.(event),
            onForceRestart: (gracePeriodMs) => {
                logger.warn(`[CodexAppServer] interrupt did not settle turn in ${gracePeriodMs}ms; force-restarting app-server`);
            },
        });
    }

    /**
     * Send a user turn and wait for it to complete.
     * Returns when task_complete or turn_aborted is received.
     */
    async sendTurn(prompt: string, opts?: TurnStartOptions): Promise<void> {
        const owner = this.pendingTurnCompletion;
        await sendCodexTurn({
            threadId: this._threadId,
            buildParams: () => buildTurnStartParams(this._threadId!, prompt, opts),
            request: (params) => this.request('turn/start', params) as Promise<{ turn?: { id?: unknown } }>,
            setTurnId: (turnId) => {
                if (this.pendingTurnCompletion === owner) {
                    this._turnId = turnId;
                    if (turnId && opts?.clientUserMessageId) {
                        this.runtime?.patch({ delivery: { id: opts.clientUserMessageId, status: 'received' } });
                    }
                }
            },
            setPendingTurnId: (turnId) => {
                if (owner && this.pendingTurnCompletion === owner) owner.turnId = turnId;
            },
        });
    }

    /**
     * Send a user turn and wait for it to complete (task_complete or turn_aborted).
     * Returns { aborted: true } if the turn was aborted (user cancel, permission reject, etc.).
     */
    async sendTurnAndWait(prompt: string, opts?: TurnStartOptions & { turnTimeoutMs?: number }): Promise<TurnCompletionResult> {
        return this.waitForOperation(() => this.sendTurn(prompt, opts), opts?.turnTimeoutMs);
    }

    async launchAndWait(action:Launch,generation:string) {
        const threadId=this._threadId;
        return this.waitForOperation(async()=>{
            if(!threadId||threadId!==this._threadId||generation!==this.runtime?.state.generation)throw new Error('Codex thread changed');
            const owner=this.pendingTurnCompletion;
            const result=await (action.type==='review'?
                this.request('review/start',{threadId,target:action.target.type==='commit'?{...action.target,title:null}:action.target,delivery:'inline'}):
                this.request('thread/queue/start',{threadId,queuedSubmissionId:action.id})) as {turn?:{id?:string}};
            if(owner&&this.pendingTurnCompletion===owner&&result?.turn?.id){
                this._turnId=result.turn.id;
                owner.turnId=result.turn.id;
            }
        });
    }

    async compactThreadAndWait(): Promise<TurnCompletionResult> {
        const threadId = this._threadId;
        if (!threadId) throw new Error('No active Codex thread');
        return this.waitForOperation(async () => {
            await this.request('thread/compact/start', { threadId });
        });
    }

    private waitForOperation(sendTurn: () => Promise<void>, timeoutMs?: number): Promise<TurnCompletionResult> {
        let owner: typeof this.pendingTurnCompletion = null;
        return runCodexSendTurnAndWait({
            pendingInterrupt: this.pendingInterrupt,
            timeoutMs,
            setPendingTurn: (resolve) => {
                if (this.pendingTurnCompletion) throw new Error('A Codex turn is already in progress');
                owner = { resolve, turnId: null };
                this.pendingTurnCompletion = owner;
            },
            clearPendingTurn: () => {
                if (this.pendingTurnCompletion === owner) this.pendingTurnCompletion = null;
            },
            resolveOnTimeout: () => {
                if (owner && this.pendingTurnCompletion === owner) {
                    logger.warn(`[CodexAppServer] Turn timed out after ${timeoutMs}ms — treating as abort`);
                    this.resolvePendingTurn(true, 'timeout');
                }
            },
            sendTurn,
        });
    }

    async interruptTurn(): Promise<void> {
        if (!this._threadId) return;
        if (!this._turnId) {
            logger.debug('[CodexAppServer] interruptTurn: no active turnId, skipping');
            return;
        }
        this.pendingInterrupt = interruptCodexTurn({
            threadId: this._threadId,
            turnId: this._turnId,
            request: (params: InterruptConversationParams) => this.request('turn/interrupt', params),
            onError: (error) => {
                // Ignore if no turn is active
                logger.debug('[CodexAppServer] interruptTurn error (may be expected):', error);
            },
            onFinally: () => {
                this.pendingInterrupt = null;
            },
        });
        return this.pendingInterrupt;
    }

    hasSteerableActiveTurn(): boolean {
        return !!this._threadId && !!this._turnId && this.hasPendingTurnCompletion();
    }

    async steerActiveTurn(prompt: string, opts?: {
        clientUserMessageId?: string | null;
    }): Promise<{ steered: true; turnId: string } | { steered: false; reason: 'no-active-turn' | 'rejected' | 'unconfirmed' | 'failed'; error?: unknown }> {
        const threadId = this._threadId;
        const turnId = this._turnId;
        const epoch = this.processEpoch;
        const result = await steerCodexActiveTurn({
            threadId: this._threadId,
            turnId: this._turnId,
            hasPendingTurn: this.hasPendingTurnCompletion(),
            prompt,
            clientUserMessageId: opts?.clientUserMessageId,
            request: (params: SteerConversationParams) => this.request('turn/steer', params) as Promise<SteerConversationResponse>,
            onError: (error) => {
                logger.debug('[CodexAppServer] steerActiveTurn failed', error);
            },
        });
        if (!result.steered && result.reason === 'unconfirmed' && threadId && turnId && opts?.clientUserMessageId &&
            epoch === this.processEpoch && threadId === this._threadId && this.connected) {
            const history = await this.readThread({ threadId, targetTurnId: turnId }).catch(() => null);
            if (epoch === this.processEpoch && threadId === this._threadId && history?.thread.turns?.some(turn =>
                turn.id === turnId && turn.items.some(item => item.type === 'userMessage' && 'clientId' in item &&
                    item.clientId === opts.clientUserMessageId))) return { steered: true, turnId };
        }
        return result;
    }

    // ─── State queries ──────────────────────────────────────────

    hasActiveThread(): boolean {
        return this._threadId !== null;
    }

    /** Forget the current conversation so the next prompt creates a new thread. */
    clearThreadState(): void {
        this.runtime?.reset();
        clearCodexThreadState({
            threadId: this._threadId,
            turnId: this._turnId,
            resolvePendingTurn: (aborted, reason) => this.resolvePendingTurn(aborted, reason),
            setThreadId: (threadId) => { this._threadId = threadId; },
            setTurnId: (turnId) => { this._turnId = turnId; },
            setThreadDefaults: (defaults) => { this.threadDefaults = defaults; },
            completedTurnIds: this.completedTurnIds,
            disconnectedTurnIds: this.disconnectedTurnIds,
            recoveredTurnIds: this.recoveredTurnIds,
            rawFileChangesByItemId: this.rawFileChangesByItemId,
            onLog: (threadId, turnId) => logger.debug(
                `[CodexAppServer] Clearing thread state: thread=${threadId} turn=${turnId}`,
            ),
        });
    }

    // ─── JSON-RPC transport ─────────────────────────────────────

    /** Default timeout for RPC requests (ms). */
    private static readonly REQUEST_TIMEOUT_MS = 30_000;

    private request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown> {
        const timeout = timeoutMs ?? CodexAppServerClient.REQUEST_TIMEOUT_MS;
        return dispatchCodexRequest({
            method,
            params,
            timeoutMs: timeout,
            processEpoch: this.processEpoch,
            stdin: this.process?.stdin,
            nextId: () => this.nextId++,
            pending: this.pending,
            onWrite: (requestMethod, id) => logger.debug(`[CodexAppServer] → ${requestMethod} (id=${id})`),
        });
    }

    private notify(method: string, params?: unknown): void {
        dispatchCodexNotification({
            stdin: this.process?.stdin,
            method,
            params,
            onWrite: (writtenMethod) => logger.debug(`[CodexAppServer] → ${writtenMethod} (notification)`),
        });
    }

    private respond(id: number | string, result: unknown): void {
        dispatchCodexResponse({
            stdin: this.process?.stdin,
            id,
            result,
            onWrite: (responseId) => logger.debug(`[CodexAppServer] → response (id=${responseId})`),
        });
    }

    private handleLine(line: string, sourceEpoch: number = this.processEpoch): void {
        routeCodexInboundTransportLine({
            line,
            sourceEpoch,
            currentEpoch: this.processEpoch,
            pending: this.pending,
            onInvalidJson: (rawLine) => logger.debug('[CodexAppServer] Non-JSON line:', rawLine.substring(0, 200)),
            onIgnored: (rawLine) => logger.debug('[CodexAppServer] Unhandled transport message:', rawLine.substring(0, 300)),
            onStaleResponse: (id) => logger.debug(`[CodexAppServer] Ignoring response from stale epoch for id=${id}`),
            onServerRequest: (id, method, params) => this.handleServerRequest(id, method, params),
            onServerRequestError: (error) => logger.debug('[CodexAppServer] Error handling server request:', error),
            onNotification: (method, params) => this.handleNotification(method, params),
        });
    }

    private createApprovalResponder(id: number | string, cancelResult: unknown): (result: unknown) => void {
        return createPendingApprovalResponder({
            id,
            cancelResult,
            pending: this.pendingApprovalResponses,
            respond: (responseId, result) => {
                this.approvalCalls.delete(responseId);
                this.respond(responseId, result);
            },
        });
    }

    private cancelPendingApprovals(): void {
        for(const call of this.approvalCalls.values())this.onRequestResolved?.(call);
        const cancelled = cancelPendingApprovalResponses(this.pendingApprovalResponses);
        if (cancelled > 0) {
            logger.debug(`[CodexAppServer] Cancelled ${cancelled} pending approval(s)`);
        }
    }

    private async handleServerRequest(id: number | string, method: string, params: any): Promise<void> {
        if (this.pendingApprovalResponses.has(id)) return;
        const requestKey = typeof id === 'string' ? 's:' + id : String(id);
        const foreign = this._threadId && params?.threadId && params.threadId !== this._threadId;
        const schema = params?.requestedSchema;
        const toolConfirmation = params?.mode === 'form' && params?._meta?.codex_approval_kind === 'mcp_tool_call'
            && schema?.type === 'object' && schema.properties && typeof schema.properties === 'object'
            && !Array.isArray(schema.properties) && Object.keys(schema.properties).length === 0
            && (schema.required === undefined || (Array.isArray(schema.required) && !schema.required.length));
        if (method === 'mcpServer/elicitation/request' && !toolConfirmation && (schema || params?.mode)) {
            const deny={action:'decline',content:null,_meta:null};
            const respond=this.createApprovalResponder(id,deny);
            const callId='form:'+this.processEpoch+':'+requestKey;
            this.approvalCalls.set(id,callId);
            if(foreign || !this.formHandler)return respond(deny);
            try {respond(await this.formHandler(callId,params));}catch{respond(deny);}
            return;
        }
        if (method === 'item/permissions/requestApproval') {
            const deny = { permissions: {}, scope: 'turn' };
            const respond = this.createApprovalResponder(id, deny);
            const callId = 'grant:' + this.processEpoch + ':' + requestKey;
            this.approvalCalls.set(id, callId);
            const { network, fileSystem } = params?.permissions ?? {};
            if (foreign || (!network && !fileSystem)) return respond(deny);
            const permissions: Record<string,unknown> = {};
            let scope:'turn'|'session'='session';
            const live=this.pendingApprovalResponses.get(id);
            try {
                for(const [key,value] of Object.entries({network,fileSystem})) {
                    if(!value)continue;
                    const part=callId+':'+key;
                    this.approvalCalls.set(id,part);
                    const decision=await this.handleApproval({type:'permissions',callId:part,toolName:'CodexPermissions',
                        input:{permissions:{[key]:value},cwd:params.cwd,reason:params.reason}});
                    if(this.pendingApprovalResponses.get(id)!==live)return;
                    if(decision==='abort')return respond(deny);
                    if(decision==='approved'||decision==='approved_for_session'){
                        permissions[key]=value;
                        if(decision==='approved')scope='turn';
                    }
                }
                if(Object.keys(permissions).length)return respond({permissions,scope});
            } catch { /* fail closed */ }
            return respond(deny);
        }
        if (method === 'item/tool/requestUserInput') {
            if (foreign) return this.respond(id, { answers: {} });
            const respond = this.createApprovalResponder(id, { answers: {} });
            try {
                const callId = `codex-input:${this.processEpoch}:${params?.itemId ?? id}:${requestKey}`;
                this.approvalCalls.set(id, callId);
                respond(await this.userInputHandler?.(callId, params?.questions) ?? { answers: {} });
            } catch {
                respond({ answers: {} });
            }
            return;
        }
        await handleCodexServerRequestLifecycle({
            id,
            method,
            params,
            rawFileChangesByItemId: this.rawFileChangesByItemId,
            createApprovalResponder: (responseId, cancelResult) => this.createApprovalResponder(responseId, cancelResult),
            handleApproval: (approval) => {
                if (foreign) return Promise.resolve('denied' as const);
                const callId = typeof id === 'string' ? approval.callId + ':' + requestKey : approval.callId;
                this.approvalCalls.set(id, callId);
                return this.handleApproval({ ...approval, callId });
            },
            respondUnknown: (requestId, requestMethod) => {
                logger.debug(`[CodexAppServer] Unknown server request: ${requestMethod}`);
                this.respond(requestId, {});
            },
        });
    }

    private async handleApproval(params: Parameters<ApprovalHandler>[0]): Promise<ReviewDecision> {
        return resolveCodexApproval(
            this.approvalHandler,
            params,
            (error) => logger.debug('[CodexAppServer] Approval handler error:', error),
        );
    }

    private verifyTerminal(turnId: string, attempt = 0) {
        const threadId = this._threadId;
        const epoch = this.processEpoch;
        const owner = this.pendingTurnCompletion;
        if (!threadId || !owner || this.checkingTerminal) return;
        const delay = attempt < 3 ? 350 * (2 ** attempt) : Math.min(30000, 5000 * (2 ** Math.min(attempt - 3, 3)));
        if (attempt >= 3 && this.automaticTurn) {
            this.runtime?.patch({notice: '自动轮次仍在核对，暂缓下一条输入。', retryAt: Date.now() + delay});
        }
        const current = () => this.processEpoch === epoch && threadId === this._threadId &&
            owner === this.pendingTurnCompletion && (owner.turnId ?? this._turnId) === turnId;
        // Give the authoritative terminal event precedence over earlier UI hints.
        const timer = setTimeout(async () => {
            try {
                if (!current()) return;
                const { thread } = await this.readThread({ threadId, includeTurns: true, targetTurnId: turnId });
                const turn = thread.turns?.find(t => t.id === turnId);
                if (!current() || !turn || typeof turn.status !== 'string') return;
                if (['completed','failed','interrupted','cancelled','canceled','aborted'].includes(turn.status)) {
                    this.emitRawTurnCompletion(turnId, turn.status, turn.error, 'thread/read');
                }
            } catch (error) {
                logger.debug('[Codex] Unable to confirm final turn status', error);
            } finally {
                if (this.checkingTerminal?.timer === timer) this.checkingTerminal = undefined;
                if ((attempt < 2 || this.automaticTurn) && current()) this.verifyTerminal(turnId, attempt + 1);
            }
        }, delay);
        this.checkingTerminal = { timer };
        timer.unref();
    }

    private handleNotification(method: string, params: any): void {
        if (params?.threadId && this._threadId && params.threadId !== this._threadId) return;
        if (method === 'serverRequest/resolved') {
            const id = params?.requestId;
            const callId = this.approvalCalls.get(id);
            this.pendingApprovalResponses.delete(id);
            this.approvalCalls.delete(id);
            if (callId) this.onRequestResolved?.(callId);
            return;
        }
        // A late terminal must not clear another turn's id or close its UI.
        const legacy = parseCodexLegacyNotification(method, params);
        const terminalId = legacy.handled && legacy.isTerminal
            ? legacy.turnId
            : method === 'turn/completed' ? extractCodexTurnId(params) : null;
        const currentId = this.pendingTurnCompletion?.turnId ?? this._turnId;
        const incoming = extractCodexTurnId(params);
        if (incoming && (method.startsWith('item/') || method.startsWith('turn/')) && currentId && incoming !== currentId) return;
        if (method === 'turn/completed' && !terminalId && currentId) {
            this.verifyTerminal(currentId);
            return;
        }
        if (incoming && this.completedTurnIds.has(incoming) && (method.startsWith('turn/') || method.startsWith('item/'))) return;
        if (currentId && this.pendingTurnCompletion && ((method === 'thread/status/changed' && params?.status?.type === 'idle')
            || (method === 'item/completed' && params?.item?.phase === 'final_answer'))) {
            this.verifyTerminal(currentId);
        }
        if (terminalId && (this.completedTurnIds.has(terminalId) || (currentId && terminalId !== currentId))) return;
        if(params && typeof params==='object'){
            this.runtime?.event(method,params);
            if (this.runtime && (method==='thread/goal/updated'||method==='thread/goal/cleared')) return;
            if(method==='turn/diff/updated' && typeof params.diff==='string'){
                this.eventHandler?.({type:'turn_diff',unified_diff:params.diff});
            }
            if(method==='item/started'||method==='item/completed'){
                const item=params.item;
                if(item?.type==='userMessage' && this.runtime?.takeQueuedMessage(item.clientId)){
                    this.eventHandler?.({type:'queued_user_message',item,turn_id:incoming});
                }
                if(item?.type==='collabAgentToolCall') {
                    this.eventHandler?.({...item,type:method==='item/started'?'collab_agent_begin':'collab_agent_end',call_id:item.id});
                } else if(item?.type==='subAgentActivity' && method==='item/completed'){
                    this.eventHandler?.({...item,type:'subagent_activity'});
                } else if(item?.type==='exitedReviewMode' && method==='item/completed' && typeof item.review==='string'){
                    this.eventHandler?.({type:'agent_message',item_id:item.id,message:item.review,phase:'final_answer'});
                }
            }
        }
        handleCodexNotificationLifecycle({
            method,
            params,
            getProtocol: () => this.notificationProtocol,
            setProtocol: (protocol) => { this.notificationProtocol = protocol; },
            getTurnId: () => this._turnId,
            setTurnId: (turnId) => { this._turnId = turnId; },
            hasPendingTurn: () => this.pendingTurnCompletion !== null,
            markPendingTurnStarted: (turnId) => this.markPendingTurnStarted(turnId),
            emitRawTurnCompletion: (turnId, status, error, source) => this.emitRawTurnCompletion(turnId, status, error, source),
            rememberCompletedTurnId: (turnId) => this.rememberCompletedTurnId(turnId),
            tryResolvePendingTurn: (aborted, turnId, source) => this.tryResolvePendingTurn(aborted, turnId, source),
            rawFileChangesByItemId: this.rawFileChangesByItemId,
            emit: (event) => this.eventHandler?.(event),
            logLifecycle: (lifecycleMethod) => logger.debug(`[CodexAppServer] Lifecycle notification: ${lifecycleMethod}`),
            logMcp: (payload) => logger.debug(`[CodexAppServer] mcpServer startup status:`, payload),
            logUnhandled: (notificationMethod) => logger.debug(`[CodexAppServer] Notification: ${notificationMethod}`),
            logRaw: (rawMethod) => logger.debug(`[CodexAppServer] Raw notification: ${rawMethod}`),
        });
    }
}
