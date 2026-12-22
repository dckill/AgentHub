import { randomUUID } from 'node:crypto';
import {
    NativeActionRequestSchema, NativeActionResponseSchema, NativeRuntimeSchema, SessionControlResponseSchema,
    type SupportedAgent,
    supportedAgentSchema,
    createRpcRequestEnvelope,
    serializeRpcRequestEnvelope,
    parseRpcResponseEnvelopeWire,
    parseRpcResponse,
    parseRpcFailure,
    getRpcRoute,
    RPC_DEFAULT_TTL_MS,
    RPC_LAUNCH_CLIENT_MS,
    type RpcRequestEnvelope,
    RPC_TRANSPORT_RESULT_UNKNOWN,
} from '@artsum/agenthub-wire';
import { io, Socket } from 'socket.io-client';
import type { Config } from './config';
import type { DecryptedMachine } from './api';
import { decodeBase64, encodeBase64, encrypt, decrypt } from './encryption';

export type { SupportedAgent } from '@artsum/agenthub-wire';

export type SpawnMachineSessionResult =
    | { type: 'success'; sessionId: string }
    | { type: 'requestToApproveDirectoryCreation'; directory: string }
    | { type: 'error'; errorMessage: string };

type RpcAck = {
    ok: boolean;
    result?: string;
    error?: string;
};

function resultUnknownError(requestId: string): Error & { code: 'RESULT_UNKNOWN'; requestId: string } {
    return Object.assign(new Error(
        `RESULT_UNKNOWN: The request may already have executed. Do not automatically retry; check the machine sessions first. Request ID ${requestId} is for diagnosis only, not a retry token.`,
    ), { code: 'RESULT_UNKNOWN' as const, requestId });
}

function waitForConnect(socket: Socket, timeoutMs = 10_000): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        if (socket.connected) {
            resolve();
            return;
        }

        const timeout = setTimeout(() => {
            socket.off('connect', onConnect);
            socket.off('connect_error', onError);
            reject(new Error('Timeout waiting for socket connection'));
        }, timeoutMs);

        const onConnect = () => {
            clearTimeout(timeout);
            socket.off('connect_error', onError);
            resolve();
        };

        const onError = (error: Error) => {
            clearTimeout(timeout);
            socket.off('connect', onConnect);
            reject(error);
        };

        socket.once('connect', onConnect);
        socket.once('connect_error', onError);
    });
}

function normalizeRpcError(error: string | undefined, machineId: string): string {
    if (!error) {
        return 'RPC call failed';
    }
    if (error === 'RPC method not available') {
        return `Machine ${machineId} is offline or its daemon is not connected.`;
    }
    return error;
}

async function dispatchLaunch(
    socket: Socket,
    machine: DecryptedMachine,
    request: RpcRequestEnvelope,
): Promise<SpawnMachineSessionResult> {
    const params = encodeBase64(encrypt(
        machine.encryption.key, machine.encryption.variant, serializeRpcRequestEnvelope(request),
    ));

    const response = await socket.timeout(RPC_LAUNCH_CLIENT_MS).emitWithAck('rpc-call', {
        method: getRpcRoute(machine.id, request.method),
        params,
    }).catch(() => { throw resultUnknownError(request.requestId); }) as RpcAck;

    if (!response.ok) {
        if (response.error === RPC_TRANSPORT_RESULT_UNKNOWN || response.error === 'RPC target disconnected'
            || response.error === 'operation has timed out') {
            throw resultUnknownError(request.requestId);
        }
        throw new Error(normalizeRpcError(response.error, machine.id));
    }
    if (!response.result || response.result === RPC_TRANSPORT_RESULT_UNKNOWN) {
        throw resultUnknownError(request.requestId);
    }

    const decrypted = decrypt(
        machine.encryption.key,
        machine.encryption.variant,
        decodeBase64(response.result),
    );

    const { payload } = parseRpcResponseEnvelopeWire(decrypted, {
        expectedScope: request.scope,
        expectedMethod: request.method,
        expectedRequestId: request.requestId,
    });
    const failure = parseRpcFailure(payload);
    if (failure) {
        if (failure.__rpcError.code === 'RESULT_UNKNOWN') throw resultUnknownError(request.requestId);
        throw new Error(failure.__rpcError.message);
    }
    return parseRpcResponse(request.method, payload) as SpawnMachineSessionResult;
}

export async function spawnSessionOnMachine(
    config: Config,
    machine: DecryptedMachine,
    token: string,
    options: {
        directory: string;
        approvedNewDirectoryCreation?: boolean;
        agent?: SupportedAgent;
        providerToken?: string;
    },
): Promise<SpawnMachineSessionResult> {
    const agent = supportedAgentSchema.optional().parse(options.agent);
    const socket = io(config.serverUrl, {
        auth: {
            token,
        },
        path: '/v1/updates',
        transports: ['websocket'],
        autoConnect: false,
        reconnection: false,
    });

    socket.connect();

    try {
        await waitForConnect(socket);

        const issuedAt = Date.now();
        const request = createRpcRequestEnvelope({
            scope: machine.id,
            method: 'spawn-agenthub-session',
            requestId: randomUUID(),
            issuedAt,
            expiresAt: issuedAt + RPC_DEFAULT_TTL_MS,
            payload: {
                type: 'spawn-in-directory',
                directory: options.directory,
                approvedNewDirectoryCreation: options.approvedNewDirectoryCreation ?? false,
                token: options.providerToken,
                agent,
            },
        });
        return await dispatchLaunch(socket, machine, request);
    } finally {
        socket.close();
    }
}

export async function resumeSessionOnMachine(
    config: Config,
    machine: DecryptedMachine,
    token: string,
    sessionId: string,
    runnerEpoch?: number,
): Promise<SpawnMachineSessionResult> {
    const socket = io(config.serverUrl, {
        auth: {
            token,
        },
        path: '/v1/updates',
        transports: ['websocket'],
        autoConnect: false,
        reconnection: false,
    });

    socket.connect();

    try {
        await waitForConnect(socket);

        const issuedAt = Date.now();
        const request = createRpcRequestEnvelope({
            scope: machine.id,
            method: 'resume-agenthub-session',
            requestId: randomUUID(),
            issuedAt,
            expiresAt: issuedAt + RPC_DEFAULT_TTL_MS,
            payload: { sessionId, runnerEpoch },
        });
        return await dispatchLaunch(socket, machine, request);
    } finally {
        socket.close();
    }
}

/** Explicit, one-operation control lease. Never borrow a phone's device ID. */
export async function requestCodexReview(
    config: Config, session: import('./api').DecryptedSession, token: string,
    options: { baseCommit: string; summary: string; expectedDigest?: string },
) {
    const runtime = NativeRuntimeSchema.parse((session.agentState as {native?: unknown} | null)?.native);
    if (!session.active || runtime.provider !== 'claude' || runtime.phase !== 'idle' || !runtime.sourceTurnId ||
        !runtime.capabilities.includes('delegate') || runtime.delegation?.status === 'running' ||
        runtime.delegation?.sourceTurnId === runtime.sourceTurnId) throw new Error('No eligible Claude delivery');
    const payload = NativeActionRequestSchema.parse({ generation: runtime.generation,
        action: options.expectedDigest
            ? { type: 'delegate', sourceTurnId: runtime.sourceTurnId, ...options }
            : { type: 'preview-review', sourceTurnId: runtime.sourceTurnId, baseCommit: options.baseCommit, summary: options.summary } });
    const sessionId = session.id;
    const deviceId = 'agenthub-agent-' + randomUUID();
    const socket = io(config.serverUrl, {
        auth: { token, deviceId, clientType: 'user-scoped' }, path: '/v1/updates',
        transports: ['websocket'], autoConnect: false, reconnection: false,
    });
    let epoch: number | undefined;
    try {
        socket.connect();
        await waitForConnect(socket);
        const lease = SessionControlResponseSchema.parse(await socket.timeout(10000)
            .emitWithAck('session-control-claim', { sessionId, deviceId }));
        if (lease.result !== 'granted' || lease.sessionId !== sessionId || lease.activeDeviceId !== deviceId)
            throw new Error('Session control unavailable');
        epoch = lease.controlEpoch;
        const requestId = randomUUID();
        const issuedAt = Date.now();
        const envelope = serializeRpcRequestEnvelope({
            scope: sessionId, method: 'native-action', requestId, issuedAt, expiresAt: issuedAt + RPC_DEFAULT_TTL_MS,
            control: { deviceId, epoch }, payload,
        });
        const { key, variant } = session.encryption;
        const ack: RpcAck = await socket.timeout(15000).emitWithAck('rpc-call', {
            method: getRpcRoute(sessionId, 'native-action'), params: encodeBase64(encrypt(key, variant, envelope)),
        }).catch(() => { throw resultUnknownError(requestId); });
        if (!ack.ok || !ack.result || ack.result === RPC_TRANSPORT_RESULT_UNKNOWN) throw resultUnknownError(requestId);
        const response = parseRpcResponseEnvelopeWire(decrypt(key, variant, decodeBase64(ack.result)), {
            expectedScope: sessionId, expectedRequestId: requestId, expectedMethod: 'native-action',
        });
        const failure = parseRpcFailure(response.payload);
        if (failure) {
            if (failure.__rpcError.code === 'RESULT_UNKNOWN') throw resultUnknownError(requestId);
            throw new Error(failure.__rpcError.message);
        }
        const result = NativeActionResponseSchema.parse(response.payload);
        if (!options.expectedDigest && !result.preview) throw new Error('Missing review preview');
        return result;
    } finally {
        if (epoch !== undefined) await socket.timeout(3000).emitWithAck('session-control-release',
            { sessionId, deviceId, expectedEpoch: epoch }).catch(() => undefined);
        socket.close();
    }
}
