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

import type { CodexRuntime } from '../native/codexRuntime';
import type { ChildProcess } from 'node:child_process';
import { spawn as crossSpawn } from 'cross-spawn';
import { createInterface,type Interface as ReadlineInterface } from 'node:readline';
import { logger } from '@/ui/logger';
import type {
EventMsg
} from './codexAppServerTypes';
import type { SandboxConfig } from '@/persistence';
import { initializeSandbox,wrapForMcpTransport } from '@/sandbox/manager';
import packageJson from '../../package.json';
import { rememberBoundedTurnId } from './boundedTurnSet';
import type { CodexRawFileChanges } from './codexRawItemRouting';
import { type PendingCodexRequest } from './codexResponseResolution';
import { terminateCodexProcess } from './codexProcessTermination';
import { reportCodexProcessFailure } from './codexProcessFailure';
import { buildCodexProcessEnvironment } from './codexProcessEnvironment';
import { rejectPendingCodexRequests } from './codexPendingRequestCleanup';
import { emitCodexRawTurnCompletion } from './codexRawTurnCompletion';
import { runCodexDisconnectLifecycle } from './codexDisconnectLifecycle';
import { attachCodexProcessLifecycle } from './codexProcessLifecycle';
import type { TurnCompletionResult } from './codexTurnCompletionWaiter';
import type { CodexThreadDefaults } from './codexThreadDefaults';
import { initializeCodexAppServer } from './codexInitializeHandshake';
import { spawnCodexAppServerProcess } from './codexProcessSpawn';
import { readCodexCliVersion } from './codexRuntimeCapabilities';
import { getCodexCapabilities } from './codexCapabilities';
import type { ApprovalHandler } from './codexApprovalTypes';
export abstract class CodexConnection {
    protected process: ChildProcess | null = null;
    private readline: ReadlineInterface | null = null;
    protected nextId = 1;
    protected pending = new Map<number, PendingCodexRequest>();
    protected processEpoch = 0;
    protected connected = false;
    private opening?: { controller: AbortController; promise: Promise<void> };
    private closing?: Promise<void>;
    supportsRollback = false;
    private sandboxConfig?: SandboxConfig;
    private sandboxCleanup: (() => Promise<void>) | null = null;
    public sandboxEnabled = false;

    runtime?: CodexRuntime;

    protected openRuntime() {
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
    protected _threadId: string | null = null;
    protected _turnId: string | null = null;
    protected threadDefaults: CodexThreadDefaults | null = null;

    // Turn completion tracking for the currently active sendTurnAndWait call.
    // A completion event only resolves once we have seen task_started for this turn.
    protected pendingTurnCompletion: {
        resolve: (result: TurnCompletionResult) => void;
        turnId: string | null;
    } | null = null;
    protected automaticTurn?: Promise<void>;
    async waitForAutomaticTurns() {
        while (this.automaticTurn) await this.automaticTurn;
    }

    protected pendingApprovalResponses = new Map<number | string, () => void>();
    protected approvalCalls = new Map<number | string, string>();
    onRequestResolved?: (callId: string) => void;
    protected checkingTerminal?: { timer: NodeJS.Timeout };
    protected automaticWatchdog?: NodeJS.Timeout;

    // Tracks in-flight interruptTurn() RPCs so sendTurnAndWait can wait for them
    // before starting a new turn (prevents stale turn/interrupt from aborting the next turn).
    protected pendingInterrupt: Promise<void> | null = null;
    protected notificationProtocol: 'unknown' | 'legacy' | 'raw' = 'unknown';
    protected completedTurnIds = new Set<string>();
    protected disconnectedTurnIds = new Set<string>();
    protected recoveredTurnIds = new Set<string>();
    private static readonly MAX_COMPLETED_TURN_IDS = 1024;
    protected rawFileChangesByItemId = new Map<string, CodexRawFileChanges>();

    // Handlers set by the consumer (runCodex.ts)
    protected eventHandler: ((msg: EventMsg) => void) | null = null;
    formHandler?: (callId: string, params: Record<string, unknown>) => Promise<unknown>;
    userInputHandler?: (callId: string, questions: unknown) => Promise<unknown>;
    protected approvalHandler: ApprovalHandler | null = null;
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

    protected rememberCompletedTurnId(turnId: string): void {
        rememberBoundedTurnId(this.completedTurnIds, turnId, CodexConnection.MAX_COMPLETED_TURN_IDS);
    }

    protected emitRawTurnCompletion(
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

    protected disconnectInternal(opts?: { preserveThreadState?: boolean }): Promise<void> {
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
    protected abstract request(method: string, params?: unknown, timeoutMs?: number): Promise<unknown>;
    protected abstract notify(method: string, params?: unknown): void;
    protected abstract resolvePendingTurn(aborted: boolean, reason?: TurnCompletionResult['reason']): void;
    protected abstract tryResolvePendingTurn(aborted: boolean, turnId: string | null, source: string): void;
    protected abstract handleLine(line: string, sourceEpoch?: number): void;
}
