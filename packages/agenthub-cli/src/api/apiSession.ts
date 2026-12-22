import { watchTransport } from './transportWatch';
import { InputReceipts } from './inputReceipts';
import type { DeliveryReceipt } from '@artsum/agenthub-wire';
import { uploadGeneratedImage } from './generatedImage';
import { logger } from '@/ui/logger'
import { EventEmitter } from 'node:events'
import { io, Socket } from 'socket.io-client'
import { AgentState, ClientToServerEvents, Metadata, ServerToClientEvents, Session, Update, UserMessage, UserMessageSchema, Usage } from './types'
import { decodeBase64, decrypt, decryptBlob, encodeBase64, encrypt } from './encryption';
import { backoff, delay } from '@/utils/time';
import { configuration } from '@/configuration';
import { RawJSONLines } from '@/claude/types';
import { randomUUID } from 'node:crypto';
import { AsyncLock } from '@/utils/lock';
import { RpcHandlerManager } from './rpc/RpcHandlerManager';
import { SessionControlFence } from './rpc/SessionControlFence';
import { isSessionControlRpcMethod } from '@artsum/agenthub-wire';
import { registerCommonHandlers } from '../modules/common/registerCommonHandlers';
import { calculateCost } from '@/utils/pricing';
import { shouldReconnect } from '@/utils/lidState';
import { type SessionEnvelope, type SessionTurnEndStatus } from '@artsum/agenthub-wire';
import {
    closeClaudeTurnWithStatus,
    mapClaudeLogMessageToSessionEnvelopes,
    type ClaudeSessionProtocolState,
} from '@/claude/utils/sessionProtocolMapper';
import { InvalidateSync } from '@/utils/sync';
import axios from 'axios';
import { join } from 'node:path';
import { TerminalOutboxJournal } from './terminalOutboxJournal';
import { deriveKey } from '@/utils/deriveKey';
import { attachDecodedImages, parseIncomingImageAttachment, type DecodedIncomingImage } from './attachmentInbox';
import { emitSessionUpdateWithAck, type SessionUpdateAckSocket } from './sessionUpdateAck';

/**
 * Unified agent message data types used at the mobile transport boundary.
 */
export type UnifiedAgentMessageData =
    // Core message types
    | { type: 'message'; message: string }
    | { type: 'reasoning'; message: string }
    | { type: 'thinking'; text: string }
    // Tool interactions
    | { type: 'tool-call'; callId: string; name: string; input: unknown; id: string }
    | { type: 'tool-result'; callId: string; output: unknown; id: string; isError?: boolean }
    // File operations
    | { type: 'file-edit'; description: string; filePath: string; diff?: string; oldContent?: string; newContent?: string; id: string }
    // Terminal/command output
    | { type: 'terminal-output'; data: string; callId: string }
    // Task lifecycle events
    | { type: 'task_started'; id: string }
    | { type: 'task_complete'; id: string }
    | { type: 'turn_aborted'; id: string }
    // Permissions
    | { type: 'permission-request'; permissionId: string; toolName: string; description: string; options?: unknown }
    // Usage/metrics
    | { type: 'token_count';[key: string]: unknown };

export type SupportedAgentProvider = 'codex' | 'claude';

function numberField(source: Record<string, unknown>, keys: string[]): number | undefined {
    for (const key of keys) {
        const value = source[key];
        if (typeof value === 'number' && Number.isFinite(value)) {
            return value;
        }
    }
    return undefined;
}

function recordField(source: Record<string, unknown>, keys: string[]): Record<string, unknown> | undefined {
    for (const key of keys) {
        const value = source[key];
        if (value && typeof value === 'object' && !Array.isArray(value)) {
            return value as Record<string, unknown>;
        }
    }
    return undefined;
}

function contextFromTokenUsage(data: Record<string, unknown>, aggregate: Record<string, unknown>): number | undefined {
    const explicitContext = numberField(aggregate, ['context_tokens', 'contextTokens', 'context', 'context_size', 'contextSize']);
    if (explicitContext !== undefined) {
        return explicitContext;
    }

    const last = recordField(data, ['last', 'last_token_usage', 'lastTokenUsage']);
    const lastInput = last ? numberField(last, ['input_tokens', 'inputTokens', 'input', 'prompt_tokens', 'promptTokens']) : undefined;
    if (lastInput !== undefined) {
        return lastInput;
    }

    return aggregate !== data ? numberField(aggregate, ['input_tokens', 'inputTokens', 'input', 'prompt_tokens', 'promptTokens']) : undefined;
}

type V3SessionMessage = {
    id: string;
    seq: number;
    content: { t: 'encrypted'; c: string };
    localId: string | null;
    createdAt: number;
    updatedAt: number;
};

type V3GetSessionMessagesResponse = {
    messages: V3SessionMessage[];
    hasMore: boolean;
};

type V3PostSessionMessagesResponse = {
    messages: Array<{
        id: string;
        seq: number;
        localId: string | null;
        createdAt: number;
        updatedAt: number;
    }>;
};

const SESSION_END_ACK_TIMEOUT_MS = 2_000;
const SESSION_UPDATE_ACK_TIMEOUT_MS = 30_000;
const SESSION_END_FLUSH_TIMEOUT_MS = 1_000;
const DEFAULT_FLUSH_TIMEOUT_MS = 10_000;

export class ApiSessionClient extends EventEmitter {
    private token: string;
    private renewalTimer?: NodeJS.Timeout;
    readonly sessionId: string;
    private metadata: Metadata | null;
    private metadataVersion: number;
    private agentState: AgentState | null;
    private agentStateVersion: number;
    private socket: Socket<ServerToClientEvents, ClientToServerEvents>;
    private priorReview?: NonNullable<AgentState['native']>['delegation'];

    getPreviousReview() { return this.priorReview; }

    private inputReceipts?: InputReceipts;

    private receipts() {
        if (this.runnerEpoch === undefined || !configuration.agentHubHomeDir) return;
        return this.inputReceipts ??= new InputReceipts(join(configuration.agentHubHomeDir,'input-receipts'),
            this.sessionId, this.encryptionKey, this.encryptionVariant);
    }

    recordInputDelivery(receipt: DeliveryReceipt) {
        if (this.revoked || this.isClosing || this.activationPending) return;
        try { this.receipts()?.record(receipt); }
        catch { logger.debug('[API] Failed to persist input receipt'); }
    }

    private pendingMessages: UserMessage[] = [];
    private pendingMessageCallback: ((message: UserMessage) => void) | null = null;
    private pendingImages: DecodedIncomingImage[] = [];
    private blobKey: Uint8Array | null = null;
    readonly rpcHandlerManager: RpcHandlerManager;
    private readonly controlFence: SessionControlFence;
    private agentStateLock = new AsyncLock();
    private metadataLock = new AsyncLock();
    private encryptionKey: Uint8Array;
    private encryptionVariant: 'legacy' | 'dataKey';
    private stopTransportWatch?: () => void;
    private reconnectInterval: NodeJS.Timeout | null = null;
    private isClosing = false;
    private ignoreArchiveSignal = false;
    private activationPending = false;
    private revoked = false;
    private runnerEpoch?: number;
    private resumeVersion?: number;
    private queuedNative?: NonNullable<AgentState['native']>;
    private nativeWriting?: Promise<void>;
    private readonly retiredNative = new Set<string>();
    private currentNative?: string;
    private get runnerStamp() {
        return this.runnerEpoch === undefined ? {} : { runnerEpoch: this.runnerEpoch };
    }

    private revokeRunner() {
        if (this.revoked) return;
        this.revoked = true;
        this.pendingMessages.length = 0;
        this.pendingImages.length = 0;
        this.rpcHandlerManager.onSocketDisconnect();
        this.emit('archived');
    }

    async activateRunner() {
        this.suppressNextArchiveSignal();
        this.skipExistingMessages();
        try {
            if (this.runnerEpoch === undefined) throw new Error('Missing runner epoch. Upgrade the daemon and server before resuming.');
            const { data } = await axios.get(configuration.serverUrl + '/v1/sessions/' + encodeURIComponent(this.sessionId),
                { headers: this.authHeaders(), timeout: 10000 });
            const row = data?.session;
            if (row?.id !== this.sessionId || row.runnerEpoch !== this.runnerEpoch || row.metadataVersion !== this.resumeVersion)
                throw new Error('Session changed before startup');
            const meta = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(row.metadata));
            if (!meta || meta.path !== this.metadata?.path) throw new Error('Session path changed before startup');
            this.metadata = { ...meta, hostPid: process.pid };
            this.agentState = row.agentState ? decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(row.agentState)) : null;
            this.agentStateVersion = row.agentStateVersion;
            const prior = this.agentState?.native?.delegation;
            if (prior && prior.machineId === meta.machineId && prior.parentSessionId === this.sessionId) {
                this.priorReview = prior.status === 'running' ? {...prior,status:'lost'} : prior;
            }
            await this.updateMetadata(m => ({ ...m, lifecycleState:'running', lifecycleStateSince:Date.now(),
                archivedBy:undefined, archiveReason:undefined }));
            if (this.revoked || this.activationPending) throw new Error('Session resume not confirmed');
            if (this.agentState?.native || this.agentState?.requests || this.agentState?.controlledByUser) {
                await this.updateAgentState(state => ({
                    ...state, native: undefined, requests: {}, controlledByUser: false,
                }));
                if (this.revoked) throw new Error('Runner superseded during activation');
            }
            return { runnerEpoch:this.runnerEpoch, metadataVersion:this.metadataVersion, metadata:this.metadata! };
        } catch (error) {
            await this.close();
            throw error;
        }
    }

    private resumeNextWrite = false;
    private readonly initialSeq: number;
    private needLegacyResumeCursor = false;
    private routingPage = false;
    private claudeSessionProtocolState: ClaudeSessionProtocolState = {
        currentTurnId: null,
        uuidToProviderSubagent: new Map<string, string>(),
        taskPromptToSubagents: new Map<string, string[]>(),
        providerSubagentToSessionSubagent: new Map<string, string>(),
        subagentTitles: new Map<string, string>(),
        bufferedSubagentMessages: new Map<string, RawJSONLines[]>(),
        hiddenParentToolCalls: new Set<string>(),
        startedSubagents: new Set<string>(),
        activeSubagents: new Set<string>(),
    };
    private lastSeq = 0;
    private lastHeartbeat?: { time: number; thinking: boolean; mode: 'local' | 'remote' };
    private pendingOutbox: Array<{ content: string; localId: string }> = [];
    private readonly outboxJournal: TerminalOutboxJournal | null;
    private sessionEndSendInFlight = false;
    private sessionEndSendTimer: NodeJS.Timeout | null = null;
    private sessionEndSendPromise: Promise<void> | null = null;
    private sessionEndSendResolve: (() => void) | null = null;
    private sessionEndRequested = false;
    private readonly sendSync: InvalidateSync;
    private readonly receiveSync: InvalidateSync;

    constructor(token: string, session: Session, resolveToken?: () => Promise<string>) {
        super()
        this.token = token;
        this.sessionId = session.id;
        this.initialSeq = session.seq;
        this.runnerEpoch = session.runnerEpoch;
        this.metadata = session.metadata;
        this.metadataVersion = session.metadataVersion;
        this.agentState = session.agentState;
        this.agentStateVersion = session.agentStateVersion;
        this.encryptionKey = session.encryptionKey;
        this.encryptionVariant = session.encryptionVariant;
        this.sendSync = new InvalidateSync(() => this.flushOutbox());
        this.receiveSync = new InvalidateSync(() => this.fetchMessages());
        this.outboxJournal = configuration.agentHubHomeDir
            ? new TerminalOutboxJournal(join(configuration.agentHubHomeDir, 'terminal-outbox', `${encodeURIComponent(this.sessionId)}.json`))
            : null;
        if (this.outboxJournal) {
            this.pendingOutbox = this.outboxJournal.load();
        }

        this.controlFence = new SessionControlFence(this.sessionId, async () => {
            const expected = this.runnerEpoch;
            const state = await this.socket.timeout(2_500).emitWithAck('session-control-get', { sessionId: this.sessionId });
            if (this.activationPending || this.revoked || expected !== this.runnerEpoch) return null;
            if (expected !== undefined && (state as {runnerEpoch?: number})?.runnerEpoch !== expected) {
                if (state?.result === 'state' || state?.result === 'not-found') this.revokeRunner();
                return null;
            }
            return state;
        });

        // Initialize RPC handler manager
        this.rpcHandlerManager = new RpcHandlerManager({
            scopePrefix: this.sessionId,
            authorizeEnvelope: (envelope) => !isSessionControlRpcMethod(envelope.method) || this.controlFence.authorize(envelope.control),
            encryptionKey: this.encryptionKey,
            encryptionVariant: this.encryptionVariant,
            replayProtectionRoot: join(configuration.agentHubHomeDir, 'rpc-replay'),
            logger: (msg, data) => logger.debug(msg, data)
        });
        registerCommonHandlers(this.rpcHandlerManager, this.metadata.path);

        //
        // Create socket
        //

        this.socket = io(configuration.serverUrl, {
            auth: {
                token: this.token,
                clientType: 'session-scoped' as const,
                sessionId: this.sessionId,
                agenthubClient: `cli-coding-session/${configuration.currentCliVersion}`
            },
            path: '/v1/updates',
            reconnection: false,
            timeout: 10_000,
            transports: ['websocket'],
            withCredentials: true,
            autoConnect: false
        });

        //
        // Handlers
        //

        this.socket.on('connect', () => {
            this.stopTransportWatch?.();
            this.stopTransportWatch = watchTransport(
                this.socket.io,
                ms => this.socket.timeout(ms).emitWithAck('ping'),
                () => this.socket.disconnect(),
            );
            this.lastHeartbeat = undefined;
            logger.debug('Socket connected successfully');
            if (!this.activationPending && !this.revoked) void this.controlFence.connect();
            if (this.reconnectInterval) {
                clearInterval(this.reconnectInterval);
                this.reconnectInterval = null;
            }
            if (this.activationPending || this.revoked) return;
            this.rpcHandlerManager.onSocketConnect(this.socket);
            this.receiveSync.invalidate();
            if (this.pendingOutbox.length > 0) {
                this.sendSync.invalidate();
            }
            const pendingSessionEnd = this.outboxJournal?.pendingSessionEnd();
            if (pendingSessionEnd?.sessionId === this.sessionId &&
                (pendingSessionEnd.runnerEpoch ?? 0) === (this.runnerEpoch ?? 0)) {
                this.emitSessionEndWithAck(pendingSessionEnd);
            }
        })

        this.socket.on('ephemeral', (event) => {
            if (event.type === 'session-control') this.controlFence.apply(event);
        });

        // Set up global RPC request handler
        this.socket.on('rpc-request', async (data: { method: string, params: string }, callback: (response: string) => void) => {
            callback(await this.rpcHandlerManager.handleRequest(data));
        })

        this.socket.on('disconnect', (reason) => {
            this.stopTransportWatch?.();
            logger.debug(`[API] Socket disconnected: ${reason}`);
            this.resetSessionEndSendState();
            this.controlFence.disconnect();
            this.rpcHandlerManager.onSocketDisconnect();
            if (!this.isClosing) {
                this.startSmartReconnect();
            }
        })

        this.socket.on('connect_error', (error) => {
            logger.debug('[API] Socket connection error:', error);
            this.controlFence.disconnect();
            this.rpcHandlerManager.onSocketDisconnect();
            if (!this.isClosing) {
                this.startSmartReconnect();
            }
        })

        // Server events
        this.socket.on('update', (data: Update) => {
            try {
                logger.debugLargeJson('[SOCKET] [UPDATE] Received update:', data);

                if (!data.body) {
                    logger.debug('[SOCKET] [UPDATE] [ERROR] No body in update!');
                    return;
                }

                if (this.revoked) return;
                if (data.body.t === 'new-message') {
                    const messageSeq = data.body.message?.seq;
                    if (this.isClosing || this.sessionEndRequested || this.activationPending || this.revoked || data.body.sid !== this.sessionId) return;
                    if (this.routingPage || this.lastSeq === 0 || this.needLegacyResumeCursor) {
                        this.receiveSync.invalidate();
                        return;
                    }
                    if (typeof messageSeq !== 'number' || messageSeq !== this.lastSeq + 1 || data.body.message.content.t !== 'encrypted') {
                        this.receiveSync.invalidate();
                        return;
                    }
                    const body = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(data.body.message.content.c));
                    logger.debugLargeJson('[SOCKET] [UPDATE] Received update:', body)
                    if (parseIncomingImageAttachment(body) || (this.runnerEpoch !== undefined && UserMessageSchema.safeParse(body).success)) {
                        this.receiveSync.invalidate();
                        return;
                    }
                    this.lastSeq = messageSeq;
                    void this.routeIncomingMessage(body, data.body.message.localId).catch(() => logger.debug('[API] User message handler failed'));
                } else if (data.body.t === 'update-session') {
                    if (data.body.metadata && data.body.metadata.version > this.metadataVersion) {
                        this.metadata = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(data.body.metadata.value));
                        this.metadataVersion = data.body.metadata.version;
                        // Check if session was archived from web/mobile
                        const meta = this.metadata as any;
                        if (meta?.lifecycleState === 'archiveRequested' || meta?.lifecycleState === 'archived') {
                            if (this.ignoreArchiveSignal && meta.lifecycleState === 'archived') {
                                logger.debug(`[SOCKET] Session archived (${meta.lifecycleState}) but suppressed for reconnect`);
                                this.ignoreArchiveSignal = false;
                            } else {
                                logger.debug(`[SOCKET] Session archived (${meta.lifecycleState}), exiting...`);
                                this.emit('archived');
                            }
                        }
                    }
                    if (data.body.agentState && data.body.agentState.version > this.agentStateVersion) {
                        this.agentState = data.body.agentState.value ? decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(data.body.agentState.value)) : null;
                        this.agentStateVersion = data.body.agentState.version;
                    }
                } else if (data.body.t === 'update-machine') {
                    // Session clients shouldn't receive machine updates - log warning
                    logger.debug(`[SOCKET] WARNING: Session client received unexpected machine update - ignoring`);
                } else {
                    // If not a user message, it might be a permission response or other message type
                    this.emit('message', data.body);
                }
            } catch (error) {
                logger.debug('[SOCKET] [UPDATE] [ERROR] Error handling update', { error });
            }
        });

        // DEATH
        this.socket.on('error', (error) => {
            logger.debug('[API] Socket error:', error);
        });

        //
        // Connect (after short delay to give a time to add handlers)
        //

        this.socket.connect();
        if (resolveToken) {
            let checking = false;
            this.renewalTimer = setInterval(async () => {
                if (checking || this.isClosing) return;
                checking = true;
                try {
                    const next = await resolveToken();
                    if (!next || next === this.token || this.isClosing) return;
                    this.token = next;
                    this.socket.auth = { ...this.socket.auth, token: next };
                    this.socket.disconnect();
                    this.socket.connect();
                } catch {
                    logger.debug('[API] Session credential refresh unavailable; will retry');
                } finally {
                    checking = false;
                }
            }, 60_000);
            this.renewalTimer.unref();
        }
    }

    onUserMessage(callback: (data: UserMessage) => void) {
        this.pendingMessageCallback = callback;
        while (this.pendingMessages.length > 0) {
            callback(this.pendingMessages.shift()!);
        }
    }

    recordLastUserMessageTitle(message: UserMessage) {
        const text = message.content.text.replace(/\s+/g, ' ').trim();
        if (!text) {
            return;
        }

        this.updateMetadata((metadata) => {
            if (metadata.summary?.text?.trim()) {
                return metadata;
            }
            if (metadata.lastUserMessage === text) {
                return metadata;
            }
            return {
                ...metadata,
                lastUserMessage: text,
            };
        });
    }

    private authHeaders() {
        return {
            'Authorization': `Bearer ${this.token}`,
            'Content-Type': 'application/json',
            'X-AgentHub-Client': `cli-coding-session/${configuration.currentCliVersion}`
        };
    }

    private async getBlobKey(): Promise<Uint8Array> {
        if (!this.blobKey) {
            this.blobKey = await deriveKey(
                this.encryptionKey,
                'AgentHub Blobs',
                [this.encryptionVariant === 'dataKey' ? 'session' : 'master'],
            );
        }
        return this.blobKey;
    }

    async uploadImage(bytes: Uint8Array) {
        return uploadGeneratedImage(configuration.serverUrl, this.token, this.sessionId, bytes, await this.getBlobKey());
    }

    private async downloadIncomingAttachment(ref: string): Promise<Uint8Array> {
        const reservation = await axios.post<{ downloadUrl: string; authorization?: string }>(
            `${configuration.serverUrl}/v1/sessions/${encodeURIComponent(this.sessionId)}/attachments/request-download`,
            { ref },
            { headers: this.authHeaders(), timeout: 30_000 },
        );
        const downloadUrl = reservation.data.downloadUrl;
        if (typeof downloadUrl !== 'string') throw new Error('Attachment download reservation returned no URL');
        const url = new URL(downloadUrl, configuration.serverUrl);
        const sameServer = url.origin === new URL(configuration.serverUrl).origin;
        const auth = reservation.data.authorization;
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
            || (!sameServer && (url.protocol !== 'https:' || auth === 'account' || auth === 'capability'))) {
            throw new Error('Untrusted attachment download');
        }
        const response = await axios.get<ArrayBuffer>(url.href, {
            headers: sameServer && (auth === 'account' || auth === undefined) ? { Authorization: `Bearer ${this.token}` } : undefined,
            responseType: 'arraybuffer',
            timeout: 60_000,
            maxRedirects: 0,
            maxContentLength: 10 * 1024 * 1024,
        });
        return new Uint8Array(response.data);
    }

    private async routeIncomingMessage(message: unknown, localId?: string | null) {
        const attachment = parseIncomingImageAttachment(message);
        if (attachment) {
            try {
                const encrypted = await this.downloadIncomingAttachment(attachment.ref);
                const data = decryptBlob(encrypted, await this.getBlobKey());
                if (data && !this.isClosing && !this.revoked && !this.sessionEndRequested) {
                    this.pendingImages.push({
                        data,
                        mimeType: attachment.mimeType,
                        name: attachment.name,
                        ...(attachment.width !== undefined ? { width: attachment.width } : {}),
                        ...(attachment.height !== undefined ? { height: attachment.height } : {}),
                    });
                }
            } catch (error) {
                logger.debug('[API] Failed to download incoming image attachment', {
                    sessionId: this.sessionId,
                    error: error instanceof Error ? error.message : String(error),
                });
            }
            return;
        }
        const userResult = UserMessageSchema.safeParse(message);
        if (userResult.success) {
            const routed = attachDecodedImages(userResult.data, this.pendingImages.splice(0));
            // App outbox stores its stable key on the V3 row rather than in
            // encrypted content. Preserve legacy clients' explicit keys.
            if (!routed.localKey && localId && localId.length <= 512) routed.localKey = localId;
            const id = routed.localKey;
            if (id && id.length <= 512) {
                try {
                    if (this.receipts()?.reserve(id) === false) return;
                } catch {
                    this.sendSessionEvent({ type:'message', message:'无法保存输入交付记录，已暂停该条派发，请检查本机存储。' });
                    return;
                }
            }
            if (this.pendingMessageCallback) {
                this.pendingMessageCallback(routed);
            } else {
                this.pendingMessages.push(routed);
            }
            return;
        }
        this.emit('message', message);
    }

    private async fetchMessages() {
        if (this.isClosing || this.sessionEndRequested || this.activationPending || this.revoked) return;
        if (this.needLegacyResumeCursor) {
            // Older daemons supplied the creation-time seq, which can replay
            // previously executed commands. Read a fresh boundary once.
            const { data } = await axios.get(`${configuration.serverUrl}/v1/sessions/${encodeURIComponent(this.sessionId)}`,
                { headers: this.authHeaders(), timeout: 10000 });
            if (data?.session?.id !== this.sessionId || !Number.isSafeInteger(data.session.seq) || data.session.seq < 0) {
                throw new Error('Missing resume cursor');
            }
            this.lastSeq = Math.max(this.lastSeq, data.session.seq);
            this.needLegacyResumeCursor = false;
        }
        let afterSeq = this.lastSeq;
        while (!this.isClosing && !this.sessionEndRequested) {
            const response = await axios.get<V3GetSessionMessagesResponse>(
                `${configuration.serverUrl}/v3/sessions/${encodeURIComponent(this.sessionId)}/messages`,
                {
                    params: {
                        after_seq: afterSeq,
                        limit: 100
                    },
                    headers: { ...this.authHeaders(), ...(this.runnerEpoch === undefined ? {} :
                        { 'X-AgentHub-Runner-Epoch': String(this.runnerEpoch) }) },
                    timeout: 60000
                }
            ).catch(error => {
                if (this.runnerEpoch !== undefined && error?.response?.status === 404) {
                    this.revokeRunner();
                    return null;
                }
                throw error;
            });
            if (!response || this.revoked) return;

            const messages = Array.isArray(response.data.messages) ? response.data.messages : [];
            let maxSeq = afterSeq;

            // HTTP catch-up and live push share one monotonic cursor. A push
            // may already have delivered a row while this HTTP page was in flight.
            // During image downloads defer live delivery until the page drains.
            this.routingPage = true;
            try {
                for (const message of messages) {
                    if (this.isClosing || this.sessionEndRequested || this.activationPending || this.revoked) return;
                    if (!Number.isSafeInteger(message.seq) || message.seq <= this.lastSeq) continue;
                    maxSeq = this.lastSeq = message.seq;
                    if (message.content?.t !== 'encrypted') continue;
                    try {
                        const body = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(message.content.c));
                        await this.routeIncomingMessage(body, message.localId);
                    } catch (error) {
                        logger.debug('[API] Failed to route fetched message', { sessionId: this.sessionId, seq: message.seq, error });
                    }
                }
            } finally {
                this.routingPage = false;
            }
            maxSeq = Math.max(maxSeq, this.lastSeq);
            const hasMore = !!response.data.hasMore;
            if (hasMore && maxSeq === afterSeq) {
                logger.debug('[API] fetchMessages pagination stalled, stopping to avoid infinite loop', {
                    sessionId: this.sessionId,
                    afterSeq
                });
                break;
            }
            afterSeq = maxSeq;
            if (!hasMore) {
                break;
            }
        }
    }

    private static readonly MAX_OUTBOX_BATCH_SIZE = 50;

    private async flushOutbox() {
        // Sending a later batch first can put turn-end ahead of its text and files.
        while (this.pendingOutbox.length > 0 && !this.activationPending && !this.revoked) {
            const batchSize = Math.min(this.pendingOutbox.length, ApiSessionClient.MAX_OUTBOX_BATCH_SIZE);
            const batch = this.pendingOutbox.slice(0, batchSize);
            const response = await axios.post<V3PostSessionMessagesResponse>(
                `${configuration.serverUrl}/v3/sessions/${encodeURIComponent(this.sessionId)}/messages`,
                {
                    ...this.runnerStamp, messages: batch
                },
                {
                    headers: this.authHeaders(),
                    timeout: 60000
                }
            ).catch(error => {
                if (this.runnerEpoch !== undefined && error?.response?.status === 404) {
                    this.revokeRunner();
                    return null;
                }
                throw error;
            });
            if (!response || this.revoked) return;
            const acknowledged = new Set(response.data?.messages?.map(message => message.localId));
            if (batch.some(message => !acknowledged.has(message.localId))) {
                throw new Error('Incomplete message acknowledgement');
            }
            // Send acknowledgements can skip intervening remote inputs. Only
            // received messages may advance the receive cursor.
            // Keep the in-memory batch until the durable journal ACK succeeds.
            // If the process stays alive and the filesystem is temporarily
            // unavailable, the next bounded retry must still be able to send
            // the idempotent localIds instead of silently losing the batch.
            this.outboxJournal?.acknowledge(batch.map((message) => message.localId));
            this.pendingOutbox.splice(0, batch.length);
        }
    }

    private enqueueMessage(content: unknown, invalidate: boolean = true) {
        const encrypted = encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, content));
        const entry = {
            content: encrypted,
            localId: randomUUID()
        };
        this.pendingOutbox.push(entry);
        try {
            this.outboxJournal?.append(entry);
        } catch (error) {
            logger.debug('[API] Failed to persist terminal outbox journal entry', error);
        }
        if (invalidate) {
            this.sendSync.invalidate();
        }
    }

    /**
     * Send message to session
     * @param body - Message body (can be MessageContent or raw content for agent messages)
     */
    sendClaudeSessionMessage(body: RawJSONLines) {
        const mapped = mapClaudeLogMessageToSessionEnvelopes(body, this.claudeSessionProtocolState);
        this.claudeSessionProtocolState.currentTurnId = mapped.currentTurnId;
        for (const envelope of mapped.envelopes) {
            this.sendSessionProtocolMessage(envelope);
        }
        // Track usage from assistant messages
        if (body.type === 'assistant' && body.message?.usage) {
            try {
                this.sendUsageData(body.message.usage, body.message.model);
            } catch (error) {
                logger.debug('[SOCKET] Failed to send usage data:', error);
            }
        }

        // Update metadata with summary if this is a summary message
        if (body.type === 'summary' && 'summary' in body && 'leafUuid' in body) {
            this.updateMetadata((metadata) => ({
                ...metadata,
                summary: {
                    text: body.summary,
                    updatedAt: Date.now()
                }
            }));
        }
    }

    closeClaudeSessionTurn(status: SessionTurnEndStatus = 'completed') {
        const mapped = closeClaudeTurnWithStatus(this.claudeSessionProtocolState, status);
        this.claudeSessionProtocolState.currentTurnId = mapped.currentTurnId;
        for (const envelope of mapped.envelopes) {
            this.sendSessionProtocolMessage(envelope);
        }
    }

    sendCodexMessage(body: any) {
        let content = {
            role: 'agent',
            content: {
                type: 'codex',
                data: body  // This wraps the entire Claude message
            },
            meta: {
                sentFrom: 'cli'
            }
        };
        this.enqueueMessage(content);
    }

    private enqueueSessionProtocolEnvelope(envelope: SessionEnvelope, invalidate: boolean = true) {
        const content = {
            role: 'session',
            content: envelope,
            meta: {
                sentFrom: 'cli'
            }
        };

        this.enqueueMessage(content, invalidate);
    }

    sendSessionProtocolMessage(envelope: SessionEnvelope) {
        if (envelope.role !== 'user') {
            this.enqueueSessionProtocolEnvelope(envelope);
            return;
        }

        if (envelope.ev.t !== 'text') {
            this.enqueueSessionProtocolEnvelope(envelope);
            return;
        }

        this.enqueueSessionProtocolEnvelope(envelope);
    }

    /**
     * Send a normalized supported-agent message to the session.
     * Normalizes supported agent messages to the unified envelope format.
     * 
     * @param provider - The supported agent provider sending the message.
     * @param body - The message payload (type: 'message' | 'reasoning' | 'tool-call' | 'tool-result')
     */
    sendAgentMessage(provider: SupportedAgentProvider, body: UnifiedAgentMessageData) {
        if (body.type === 'token_count') {
            this.sendTokenCountUsageData(provider, body);
        }

        let content = {
            role: 'agent',
            content: {
                type: 'acp',
                provider,
                data: body
            },
            meta: {
                sentFrom: 'cli'
            }
        };

        logger.debug(`[SOCKET] Sending normalized agent message from ${provider}:`, { type: body.type, hasMessage: 'message' in body });

        this.enqueueMessage(content);
    }

    /**
     * Send token_count usage data to the server for agents that do not emit
     * Claude-format assistant usage payloads.
     */
    sendTokenCountUsageData(provider: string, data: Record<string, unknown>, model?: string) {
        const aggregate = recordField(data, ['total', 'usage', 'tokenUsage']) ?? data;
        const input = numberField(aggregate, ['input_tokens', 'inputTokens', 'input', 'prompt_tokens', 'promptTokens']);
        const output = numberField(aggregate, ['output_tokens', 'outputTokens', 'output', 'completion_tokens', 'completionTokens']);
        const cacheCreation = numberField(aggregate, ['cache_creation_input_tokens', 'cacheCreationInputTokens', 'cacheCreation', 'cached_input_tokens_written']);
        const cacheRead = numberField(aggregate, ['cache_read_input_tokens', 'cacheReadInputTokens', 'cacheRead', 'cached_input_tokens', 'cachedInputTokens']);
        const reasoningOutput = numberField(aggregate, ['reasoning_output_tokens', 'reasoningOutputTokens', 'reasoning_output', 'reasoningOutput']);
        const total = numberField(aggregate, ['total_tokens', 'totalTokens', 'total'])
            ?? ((input ?? 0) + (output ?? 0) + (cacheCreation ?? 0) + (cacheRead ?? 0) + (reasoningOutput ?? 0));
        const context = contextFromTokenUsage(data, aggregate);
        const contextWindow = numberField(data, ['modelContextWindow', 'contextWindow', 'context_window', 'model_context_window', 'maxContextTokens', 'max_context_tokens'])
            ?? numberField(aggregate, ['modelContextWindow', 'contextWindow', 'context_window', 'model_context_window', 'maxContextTokens', 'max_context_tokens']);

        if (!total || total <= 0) {
            return;
        }

        const costTotal = numberField(data, ['cost_usd', 'costUsd', 'cost', 'total_cost', 'totalCost']) ?? 0;
        const usageReport = {
            key: `${provider}-session`,
            sessionId: this.sessionId,
            model: model ?? this.metadata?.currentModelCode,
            tokens: {
                total,
                ...(input !== undefined ? { input } : {}),
                ...(output !== undefined ? { output } : {}),
                ...(cacheCreation !== undefined ? { cache_creation: cacheCreation } : {}),
                ...(cacheRead !== undefined ? { cache_read: cacheRead } : {}),
                ...(reasoningOutput !== undefined ? { reasoning_output: reasoningOutput } : {}),
                ...(context !== undefined ? { context } : {}),
                ...(contextWindow !== undefined ? { context_window: contextWindow } : {}),
            },
            cost: {
                total: costTotal,
            }
        };

        logger.debugLargeJson('[SOCKET] Sending token_count usage data:', usageReport);
        this.socket.emit('usage-report', usageReport);
    }

    sendSessionEvent(event: {
        type: 'switch', mode: 'local' | 'remote'
    } | {
        type: 'message', message: string
    } | {
        type: 'permission-mode-changed', mode: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan'
    } | {
        type: 'ready'
    }, id?: string) {
        let content = {
            role: 'agent',
            content: {
                id: id ?? randomUUID(),
                type: 'event',
                data: event
            }
        };
        this.enqueueMessage(content);
    }

    /**
     * Send a ping message to keep the connection alive
     */
    keepAlive(thinking: boolean, mode: 'local' | 'remote') {
        if (this.isClosing || this.sessionEndRequested || this.activationPending || this.revoked) return;
        const time = Date.now();
        const previous = this.lastHeartbeat;
        if (previous && previous.thinking === thinking && previous.mode === mode
            && time >= previous.time && time - previous.time < 10_000) return;
        this.lastHeartbeat = { time, thinking, mode };
        if (process.env.DEBUG) { // too verbose for production
            logger.debug(`[API] Sending keep alive message: ${thinking}`);
        }
        this.socket.volatile.emit('session-alive', {
            ...this.runnerStamp, sid: this.sessionId,
            time,
            thinking,
            mode
        });
    }

    /**
     * Send session death message
     */
    sendSessionDeath(): Promise<void> {
        if (this.revoked || this.activationPending) return Promise.resolve();
        if (this.sessionEndSendPromise) return this.sessionEndSendPromise;
        this.sessionEndRequested = true;
        const time = Date.now();
        try {
            this.outboxJournal?.markSessionEnd(this.sessionId, time, this.runnerEpoch);
        } catch (error) {
            logger.debug('[API] Failed to persist session-end journal marker', error);
        }
        return this.emitSessionEndWithAck({ sessionId: this.sessionId, time });
    }

    private emitSessionEndWithAck(marker: { sessionId: string; time: number }): Promise<void> {
        if (this.sessionEndSendPromise) return this.sessionEndSendPromise;
        this.sessionEndSendInFlight = true;
        const promise = new Promise<void>((resolve) => {
            this.sessionEndSendResolve = resolve;
        });
        this.sessionEndSendPromise = promise;
        this.sessionEndSendTimer = setTimeout(() => {
            this.resetSessionEndSendState();
        }, SESSION_END_ACK_TIMEOUT_MS);
        this.sessionEndSendTimer.unref?.();
        this.socket.emit(
            'session-end',
            { ...this.runnerStamp, sid: marker.sessionId, time: marker.time },
            (response) => {
                if (this.sessionEndSendPromise !== promise) return;
                this.resetSessionEndSendState();
                if (response?.result !== 'success') return;
                try {
                    this.outboxJournal?.consumeSessionEnd();
                } catch (error) {
                    logger.debug('[API] Failed to consume session-end journal marker', error);
                }
            },
        );
        return promise;
    }

    private resetSessionEndSendState(): void {
        const resolve = this.sessionEndSendResolve;
        this.sessionEndSendInFlight = false;
        if (this.sessionEndSendTimer) {
            clearTimeout(this.sessionEndSendTimer);
            this.sessionEndSendTimer = null;
        }
        this.sessionEndSendPromise = null;
        this.sessionEndSendResolve = null;
        resolve?.();
    }

    /**
     * Send usage data to the server
     */
    sendUsageData(usage: Usage, model?: string) {
        // Calculate total tokens
        const totalTokens = usage.input_tokens + usage.output_tokens + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);
        const contextTokens = usage.input_tokens + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0);

        const costs = calculateCost(usage, model);

        // Transform Claude usage format to backend expected format
        const usageReport = {
            key: 'claude-session',
            sessionId: this.sessionId,
            model: model ?? this.metadata?.currentModelCode,
            tokens: {
                total: totalTokens,
                input: usage.input_tokens,
                output: usage.output_tokens,
                cache_creation: usage.cache_creation_input_tokens || 0,
                cache_read: usage.cache_read_input_tokens || 0,
                context: contextTokens,
                ...(usage.context_window !== undefined ? { context_window: usage.context_window } : {}),
            },
            cost: {
                total: costs.total,
                input: costs.input,
                output: costs.output
            }
        }
        logger.debugLargeJson('[SOCKET] Sending usage data:', usageReport)
        this.socket.emit('usage-report', usageReport);
    }

    /**
     * Returns the latest session metadata known to the client.
     */
    getMetadata(): Metadata | null {
        return this.metadata;
    }

    /**
     * Update session metadata
     * @param handler - Handler function that returns the updated metadata
     */
    suppressNextArchiveSignal() {
        this.activationPending = true;
        this.resumeVersion = this.metadataVersion;
        this.ignoreArchiveSignal = true;
        this.resumeNextWrite = true;
        // An explicit resume supersedes the previous runner's unfinished end.
        // Preserve the message outbox and normal reconnect replay semantics.
        this.resetSessionEndSendState();
    }

    skipExistingMessages() {
        if ((process.env.AGENTHUB_RECONNECT_SESSION_ID === this.sessionId &&
            process.env.AGENTHUB_RECONNECT_SNAPSHOT_SEQ !== String(this.initialSeq)) ||
            !Number.isSafeInteger(this.initialSeq) || this.initialSeq < 0) {
            this.needLegacyResumeCursor = true;
            return;
        }
        this.lastSeq = Math.max(this.lastSeq, this.initialSeq);
    }

    updateMetadata(handler: (metadata: Metadata) => Metadata) {
        const resume = this.resumeNextWrite;
        this.resumeNextWrite = false;
        return this.metadataLock.inLock(async () => {
            try {
                await backoff(async () => {
                    if (this.isClosing || this.revoked || (resume && this.sessionEndRequested)) return;
                    if (resume && this.resumeVersion !== this.metadataVersion) return this.revokeRunner();
                    const updated = handler(this.metadata!);
                    const request = {
                        socket: this.socket as unknown as SessionUpdateAckSocket,
                        event: 'update-metadata' as const,
                        data: {
                            sid: this.sessionId,
                            ...this.runnerStamp, expectedVersion: this.metadataVersion,
                            ...(resume && updated.lifecycleState === 'running' ? { resume: true } : {}),
                            metadata: encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, updated)),
                        },
                        timeoutMs: SESSION_UPDATE_ACK_TIMEOUT_MS,
                        onError: (error: unknown) => logger.debug('[SOCKET] update-metadata ack failed:', error),
                    };
                    let answer = await emitSessionUpdateWithAck<any>(request);
                    const reconcileResume = !answer && request.data.resume;
                    if (reconcileResume) {
                        // Replay at most once with the original encrypted value and
                        // CAS version. Never rebase an ambiguous resume over an archive.
                        if (this.isClosing || this.sessionEndRequested ||
                            this.metadataVersion > request.data.expectedVersion + 1) return;
                        answer = await emitSessionUpdateWithAck<any>(request);
                    }
                    if (this.isClosing) return;
                    if (answer?.result === 'stale-runner') return this.revokeRunner();
                    if (resume && (!answer || answer.result !== 'success' || !request.data.resume ||
                        (this.runnerEpoch !== undefined && answer.runnerEpoch !== this.runnerEpoch + 1) ||
                        answer.version < this.metadataVersion)) {
                        if (answer?.result === 'version-mismatch' && answer.version > this.metadataVersion) {
                            this.metadataVersion = answer.version;
                            this.metadata = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(answer.metadata));
                        }
                        return this.revokeRunner();
                    }
                    if (!answer) return;
                    if (answer.result === 'success') {
                        if (answer.version < this.metadataVersion) return;
                        this.metadata = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(answer.metadata));
                        this.metadataVersion = answer.version;
                        if (resume) {
                            this.runnerEpoch = answer.runnerEpoch;
                            this.activationPending = false;
                            this.outboxJournal?.consumeSessionEnd();
                            if (this.socket.connected) {
                                void this.controlFence.connect();
                                this.rpcHandlerManager.onSocketConnect(this.socket);
                                this.receiveSync.invalidate();
                                if (this.pendingOutbox.length) this.sendSync.invalidate();
                            }
                        }
                    } else if (answer.result === 'version-mismatch') {
                        if (answer.version > this.metadataVersion) {
                            this.metadataVersion = answer.version;
                            this.metadata = decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(answer.metadata));
                        }
                        throw new Error('Metadata version mismatch');
                    } else if (answer.result === 'error') {
                        // Hard error - ignore
                    }
                });
            } finally {
                if (resume) this.ignoreArchiveSignal = false;
            }
        });
    }

    /**
     * Update session agent state
     * @param handler - Handler function that returns the updated agent state
     */
    updateAgentState(handler: (metadata: AgentState) => AgentState) {
        return this.writeAgentState(handler);
    }

    // At most one native snapshot owns a slot in the critical state queue.
    // Changes arriving during that write replace the waiting snapshot.
    updateNativeState(snapshot: NonNullable<AgentState['native']>) {
        if (this.revoked || this.isClosing || this.retiredNative.has(snapshot.generation)) return;
        if (this.currentNative && this.currentNative !== snapshot.generation) {
            this.retiredNative.add(this.currentNative);
            if (this.retiredNative.size > 128) this.retiredNative.delete(this.retiredNative.values().next().value!);
        }
        this.currentNative = snapshot.generation;
        try {
            const recent = this.receipts()?.recent();
            this.queuedNative = recent?.length ? { ...snapshot, recentDeliveries: recent } : snapshot;
        } catch {
            this.queuedNative = snapshot;
        }
        if (this.nativeWriting) return;
        const drain = async () => {
            while (this.queuedNative && !this.revoked && !this.isClosing) {
                const next = this.queuedNative;
                this.queuedNative = undefined;
                await this.writeAgentState(s => ({ ...s, native: next }), next.generation);
            }
        };
        this.nativeWriting = drain().finally(() => {
            this.nativeWriting = undefined;
            if (this.queuedNative) this.updateNativeState(this.queuedNative);
        });
    }

    private writeAgentState(handler: (metadata: AgentState) => AgentState, nativeGeneration?: string) {
        logger.debug('Updating agent state', { version: this.agentStateVersion });
        return this.agentStateLock.inLock(async () => {
            await backoff(async () => {
                if (this.revoked || this.activationPending || this.isClosing) return;
                if (nativeGeneration && nativeGeneration !== this.currentNative) return;
                const previousGeneration = this.agentState?.native?.generation;
                const updated = handler(this.agentState || {});
                const request = {
                    socket: this.socket as unknown as SessionUpdateAckSocket,
                    event: 'update-state',
                    data: {
                        sid: this.sessionId,
                        ...this.runnerStamp, expectedVersion: this.agentStateVersion,
                        agentState: updated ? encodeBase64(encrypt(this.encryptionKey, this.encryptionVariant, updated)) : null,
                    },
                    timeoutMs: nativeGeneration ? 2500 : SESSION_UPDATE_ACK_TIMEOUT_MS,
                    onError: (error: unknown) => logger.debug('[SOCKET] update-state ack failed:', error),
                };
                let answer = await emitSessionUpdateWithAck<any>(request);
                if (!answer && this.socket.connected && !this.revoked && !this.isClosing &&
                    this.agentStateVersion === request.data.expectedVersion &&
                    (!nativeGeneration || (!this.queuedNative && this.currentNative === nativeGeneration && !updated?.native?.draft))) {
                    // A lost ACK may hide a committed approval. Replay the original CAS
                    // without running a state reducer twice. Drafts yield to newer data.
                    answer = await emitSessionUpdateWithAck<any>(request);
                }
                if (answer?.result === 'stale-runner') return this.revokeRunner();
                if (!answer || this.revoked) return;
                if (answer.result === 'success') {
                    if (answer.version < this.agentStateVersion) return;
                    this.agentState = answer.agentState ? decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(answer.agentState)) : null;
                    this.agentStateVersion = answer.version;
                    logger.debug('Agent state updated', { version: this.agentStateVersion });
                } else if (answer.result === 'version-mismatch') {
                    if (answer.version > this.agentStateVersion) {
                        this.agentStateVersion = answer.version;
                        this.agentState = answer.agentState ? decrypt(this.encryptionKey, this.encryptionVariant, decodeBase64(answer.agentState)) : null;
                    }
                    if (answer.version === request.data.expectedVersion + 1 && answer.agentState === request.data.agentState) return;
                    if (nativeGeneration && this.agentState?.native?.generation !== previousGeneration &&
                        this.agentState?.native?.generation !== nativeGeneration) return;
                    throw new Error('Agent state version mismatch');
                } else if (answer.result === 'error') {
                    // console.error('Agent state update error', answer);
                    // Hard error - ignore
                }
            });
        });
    }

    /**
     * Wait for socket buffer to flush
     */
    async flush(): Promise<void> {
        const timeoutMs = this.sessionEndRequested
            ? SESSION_END_FLUSH_TIMEOUT_MS
            : DEFAULT_FLUSH_TIMEOUT_MS;
        await Promise.race([
            Promise.all([
                this.sendSync.invalidateAndAwait(),
                this.metadataLock.inLock(() => undefined),
                this.agentStateLock.inLock(() => undefined),
                this.nativeWriting,
            ]),
            delay(timeoutMs)
        ]);
        if (!this.socket.connected) {
            return;
        }
        // Socket.IO must also retire the acknowledgement listener on timeout.
        await this.socket.timeout(timeoutMs).emitWithAck('ping').catch(() => undefined);
    }

    async close() {
        logger.debug('[API] socket.close() called');
        this.controlFence.disconnect();
        this.isClosing = true;
        this.stopTransportWatch?.();
        clearInterval(this.renewalTimer);
        this.resetSessionEndSendState();
        this.sendSync.stop();
        this.receiveSync.stop();
        if (this.reconnectInterval) {
            clearInterval(this.reconnectInterval);
            this.reconnectInterval = null;
        }
        this.socket.close();
    }

    private startSmartReconnect() {
        if (this.isClosing) return;
        if (this.reconnectInterval) return;

        this.reconnectInterval = setInterval(() => {
            if (this.isClosing) {
                clearInterval(this.reconnectInterval!);
                this.reconnectInterval = null;
                return;
            }
            if (this.socket.connected) {
                clearInterval(this.reconnectInterval!);
                this.reconnectInterval = null;
                return;
            }
            if (!shouldReconnect()) {
                logger.debug('[API] Still not ready to reconnect');
                return;
            }
            logger.debug('[API] Attempting reconnect');
            this.socket.connect();
        }, 3000);

        if (shouldReconnect()) {
            logger.debug('[API] Network up + lid open — reconnecting in 1s');
            const retry = this.reconnectInterval;
            setTimeout(() => {
                if (retry === this.reconnectInterval && !this.isClosing && !this.socket.connected && shouldReconnect()) {
                    this.socket.connect();
                }
            }, 1000);
        }
    }
}
