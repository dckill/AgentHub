import { log } from "@/utils/log";
import { Server, Socket } from "socket.io";
import type { RemoteSocket } from "socket.io";
import type { DefaultEventsMap } from "socket.io/dist/typed-events";
import { Counter, Histogram, register } from 'prom-client';
import { isSessionControlRpcMethod, isLegacyRpcReadCompatibleMethod, isRunnerLaunchRpc, RPC_LAUNCH_ACK_MS, rpcMethodNames } from '@artsum/agenthub-wire';
import { ConcurrencyLimiter } from '../utils/resourceLimits';
import { db } from '@/storage/db';
import { canControlSession } from '@/app/session/sessionControl';

// RPC routing uses Socket.IO rooms. A daemon registering method M for user U
// joins room `rpc:U:M`. Callers look the daemon up cross-replica via
// io.in(room).fetchSockets() — supplied by the cluster adapter (the streams
// adapter inherits from ClusterAdapterWithHeartbeat, which implements both
// fetchSockets-cross-replica and broadcast-ack-cross-replica).
//
// No Redis keys, no TTLs, no Lua, no keep-alive refresh path. On disconnect
// Socket.IO removes the socket from all rooms automatically.

const RPC_ROOM_PREFIX = 'rpc:';
const RPC_CALL_TIMEOUT_MS = 30_000;
const RPC_PRESENCE_POLL_MS = 2_000;
// Timeouts for cross-replica fetchSockets during the reconnect grace window.
// Exponential backoff: 2s → 4s → 8s. Reduces stream pressure under load
// (fewer timed-out requests flooding the stream) while giving later attempts
// more time to succeed when Redis is slow.
const RPC_LOOKUP_FETCH_TIMEOUTS_MS = [2_000, 4_000, 8_000];
// Timeout for in-flight presence-poll fetchSockets. Must be << RPC_CALL_TIMEOUT_MS
// so a dead replica doesn't stall each poll for the full adapter heartbeatTimeout
// (10s). 500ms keeps daemon-death detection responsive (~1s).
const RPC_PRESENCE_FETCH_TIMEOUT_MS = 500;
// How long an rpc-call waits for the daemon socket to appear in the room when
// the room is empty at call time (e.g. brief daemon reconnect window). With
// exponential backoff (2s, 4s, 8s) + 200ms sleep, iterations take 2.2s, 4.2s,
// 8.2s. 15s gives ~3 iterations with increasing timeouts — fewer requests
// under load while still catching a daemon mid-reconnect.
const RPC_RECONNECT_GRACE_MS = 15_000;
const RPC_RECONNECT_POLL_MS = 200;

function isSessionControlMethod(method: string): boolean {
    const route = parseRpcRoute(method);
    return !!route && isSessionControlRpcMethod(route.method);
}

async function isUserSessionControlDenied(userId: string, socket: Socket, method: string): Promise<boolean> {
    if (!isSessionControlMethod(method)) {
        return false;
    }
    const separator = method.indexOf(':');
    const scopeId = method.slice(0, separator);
    const session = await db.session.findFirst({
        where: { id: scopeId, accountId: userId },
        select: { id: true },
    });
    if (!session) {
        return false;
    }
    return !(await canControlSession(userId, scopeId, socket.data.deviceId));
}

const rpcCallCounter = new Counter({
    name: 'rpc_calls_total',
    help: 'Total RPC calls by method and outcome',
    labelNames: ['method', 'result'] as const,
    registers: [register]
});

const rpcCallDuration = new Histogram({
    name: 'rpc_call_duration_seconds',
    help: 'RPC call duration from receipt to response',
    labelNames: ['method', 'result'] as const,
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 15, 30],
    registers: [register]
});

const rpcLookupRetries = new Histogram({
    name: 'rpc_lookup_retries',
    help: 'Number of grace-window polls before finding daemon (0 = instant)',
    labelNames: ['method'] as const,
    buckets: [0, 1, 2, 3, 4, 5, 6, 7],
    registers: [register]
});

const rpcFetchSocketsTimeouts = new Counter({
    name: 'rpc_fetchsockets_timeouts_total',
    help: 'Cross-replica fetchSockets timeouts by context',
    labelNames: ['context'] as const,
    registers: [register]
});

// These budgets are process-local; a multi-replica deployment needs a shared quota.
const RPC_SOCKET_ROOM_LIMIT = 64;
const RPC_ACCOUNT_ROOM_LIMIT = 1024;
const accountRoomBudgets = new WeakMap<Server, Map<string, number>>();

function parseRpcRoute(method: unknown): { scope: string; method: string; versioned: boolean } | undefined {
    if (typeof method !== 'string' || method.length > 800) return;
    const parts = method.split(':');
    if (!parts[0] || parts[0].length > 512 || /\s/.test(parts[0])) return;
    const versioned = parts.length === 3 && parts[1] === 'rpc-v2';
    if (!versioned && parts.length !== 2) return;
    const base = parts[parts.length - 1];
    if (!registeredRpcMetricMethods.has(base)) return;
    return { scope: parts[0], method: base, versioned };
}

function isAllowedRoute(method: unknown): boolean {
    const route = parseRpcRoute(method);
    return !!route && (route.versioned || isLegacyRpcReadCompatibleMethod(route.method));
}

function canRegisterRoute(socket: Socket, method: unknown): boolean {
    const route = parseRpcRoute(method);
    const data = socket.data ?? {};
    const scope = data.clientType === 'machine-scoped' ? data.machineId
        : data.clientType === 'session-scoped' ? data.sessionId : undefined;
    return typeof scope === 'string' && route?.scope === scope && isAllowedRoute(method);
}

function rpcRoom(userId: string, method: string): string {
    return `${RPC_ROOM_PREFIX}${userId}:${method}`;
}

/**
 * Strip the scope prefix (machineId/sessionId) from a prefixed method name
 * to get the base method for metrics labels. Wire format: "cm9xyz123:bash" -> "bash".
 * Falls back to "unknown" if no colon separator found.
 */
const registeredRpcMetricMethods = new Set<string>(rpcMethodNames);

export function normalizeRpcMetricMethod(prefixedMethod: unknown): string {
    if (typeof prefixedMethod !== 'string' || prefixedMethod.length === 0) return 'unknown';
    const lastColon = prefixedMethod.lastIndexOf(':');
    const baseMethod = lastColon >= 0 ? prefixedMethod.substring(lastColon + 1) : prefixedMethod;
    return registeredRpcMetricMethods.has(baseMethod) ? baseMethod : 'extension';
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

type RoomSockets = RemoteSocket<DefaultEventsMap, any>[];

/**
 * fetchSockets(room) wrapped with a caller-specified timeout. Returns null (unknown, distinct from an empty room)
 * and logs on failure (cluster-adapter request timeout, peer replica
 * unresponsive). Use RPC_LOOKUP_FETCH_TIMEOUT_MS for daemon lookups (initial
 * + grace window) and RPC_PRESENCE_FETCH_TIMEOUT_MS for in-flight presence
 * polling.
 */
async function fetchRoomSockets(io: Server, room: string, timeoutMs: number, context: 'lookup' | 'presence' = 'lookup'): Promise<RoomSockets | null> {
    try {
        return await io.in(room)
            .timeout(timeoutMs)
            .fetchSockets();
    } catch (error) {
        rpcFetchSocketsTimeouts.inc({ context });
        log({ module: 'websocket' }, `fetchSockets failed for ${room} (timeout=${timeoutMs}ms): ${error}`);
        return null;
    }
}

/**
 * Poll fetchRoomSockets until it returns at least one socket OR `maxMs`
 * elapses. Uses exponential backoff on fetch timeouts (2s, 4s, 8s) to
 * reduce stream pressure when Redis is slow — fewer requests in flight
 * means less amplification of the timeout → retry → timeout spiral.
 */
async function waitForRoomMember(io: Server, room: string, maxMs: number, metricMethod: string, cancelled: () => boolean): Promise<RoomSockets | null> {
    const deadline = Date.now() + maxMs;
    let polls = 0;
    while (true) {
        const remaining = deadline - Date.now();
        if (cancelled() || remaining <= 0) return null;
        const timeoutMs = Math.min(remaining, RPC_LOOKUP_FETCH_TIMEOUTS_MS[Math.min(polls, RPC_LOOKUP_FETCH_TIMEOUTS_MS.length - 1)]);
        const sockets = await fetchRoomSockets(io, room, timeoutMs);
        if (sockets?.length) {
            rpcLookupRetries.observe({ method: metricMethod }, polls);
            return sockets;
        }
        if (Date.now() + RPC_RECONNECT_POLL_MS >= deadline || cancelled()) {
            rpcLookupRetries.observe({ method: metricMethod }, polls);
            return sockets;
        }
        polls++;
        await sleep(RPC_RECONNECT_POLL_MS);
    }
}

export function rpcHandler(userId: string, socket: Socket, io: Server) {
    const inFlightCalls = new ConcurrencyLimiter(8);
    const registeredRooms = new Set<string>();
    let disconnected = false;
    type RoomState = { desired: boolean; joined: boolean; awaitingNotice: boolean; pending?: Promise<void> };
    const roomStates = new Map<string, RoomState>();
    let budgets = accountRoomBudgets.get(io);
    if (!budgets) { budgets = new Map(); accountRoomBudgets.set(io, budgets); }
    const releaseRoom = (method: string) => {
        if (!registeredRooms.delete(method)) return;
        const next = (budgets.get(userId) ?? 1) - 1;
        if (next <= 0) budgets.delete(userId); else budgets.set(userId, next);
    };
    socket.on('disconnect', () => {
        disconnected = true;
        for (const state of roomStates.values()) state.desired = false;
        for (const method of registeredRooms) releaseRoom(method);
    });

    // One bounded state slot and worker per method. Rapid opposite requests
    // overwrite desired membership rather than accumulating a promise queue.
    const changeRegistration = (data: any, desired: boolean): Promise<void> | void => {
        if (disconnected) return;
        const { method } = data ?? {};
        const type = desired ? 'register' : 'unregister';
        if (!canRegisterRoute(socket, method)) {
            socket.emit('rpc-error', { type, error: 'RPC registration scope or method is not allowed' });
            return;
        }
        let state = roomStates.get(method);
        if (!state) {
            if (!desired) { socket.emit('rpc-unregistered', { method }); return; }
            if (roomStates.size >= RPC_SOCKET_ROOM_LIMIT) {
                socket.emit('rpc-error', { type, error: 'RPC registration budget exceeded' });
                return;
            }
            state = { desired, joined: false, awaitingNotice: false };
            roomStates.set(method, state);
        }
        if (state.awaitingNotice && state.desired !== desired) {
            socket.emit('rpc-error', {
                type: state.desired ? 'register' : 'unregister', method,
                error: 'RPC registration superseded', superseded: true,
            });
        }
        state.awaitingNotice = true;
        state.desired = desired;
        if (state.pending) return state.pending;
        const current = state;
        const reconcile = async () => {
            try {
                while (current.desired !== current.joined) {
                    if (current.desired) {
                        if (registeredRooms.size >= RPC_SOCKET_ROOM_LIMIT || (budgets.get(userId) ?? 0) >= RPC_ACCOUNT_ROOM_LIMIT) {
                            current.desired = false;
                            current.awaitingNotice = false;
                            socket.emit('rpc-error', { type: 'register', error: 'RPC registration budget exceeded' });
                            return;
                        }
                        registeredRooms.add(method);
                        budgets.set(userId, (budgets.get(userId) ?? 0) + 1);
                        try { await socket.join(rpcRoom(userId, method)); }
                        catch (error) { releaseRoom(method); throw error; }
                        current.joined = true;
                    } else {
                        await socket.leave(rpcRoom(userId, method));
                        current.joined = false;
                        releaseRoom(method);
                    }
                }
                current.awaitingNotice = false;
                if (!disconnected) socket.emit(current.joined ? 'rpc-registered' : 'rpc-unregistered', { method });
            } catch (error) {
                const failedType = current.desired ? 'register' : 'unregister';
                current.desired = current.joined;
                current.awaitingNotice = false;
                log({ module: 'websocket', level: 'error' }, `Error in RPC registration: ${error}`);
                if (!disconnected) socket.emit('rpc-error', { type: failedType, method, error: 'Internal error' });
            }
        };
        // Starting in a microtask establishes pending before adapters can
        // complete synchronously, preserving one worker per route.
        current.pending = Promise.resolve().then(reconcile).finally(() => {
            current.pending = undefined;
            if (!disconnected && current.desired !== current.joined) return changeRegistration({ method }, current.desired);
            if (!current.joined) roomStates.delete(method);
        });
        return current.pending;
    };
    socket.on('rpc-register', (data: any) => changeRegistration(data, true));
    socket.on('rpc-unregister', (data: any) => changeRegistration(data, false));

    socket.on('rpc-presence', async (data: any, callback: (response: any) => void) => {
        try {
            const { method } = data ?? {};
            if (!method || typeof method !== 'string') {
                callback?.({ ok: false, error: 'Invalid parameters: method is required' });
                return;
            }

            if (!isAllowedRoute(method)) {
                callback?.({ ok: false, error: 'RPC route is not allowed' });
                return;
            }
            const targets = await fetchRoomSockets(io, rpcRoom(userId, method), RPC_PRESENCE_FETCH_TIMEOUT_MS, 'presence');
            if (!targets) {
                callback?.({ ok: false, error: 'RPC presence lookup failed' });
                return;
            }
            callback?.({ ok: true, available: targets.length === 1 && targets[0].id !== socket.id });
        } catch (error) {
            log({ module: 'websocket', level: 'error' }, `Error in rpc-presence: ${error}`);
            callback?.({ ok: false, error: 'Internal error' });
        }
    });

    socket.on('rpc-call', async (data: any, callback: (response: any) => void) => {
        const startTime = Date.now();
        const { method, params } = data ?? {};
        let releaseConcurrency: (() => void) | null = null;

        const finish = (result: string) => {
            const durationSec = (Date.now() - startTime) / 1000;
            const m = normalizeRpcMetricMethod(method);
            rpcCallCounter.inc({ method: m, result });
            rpcCallDuration.observe({ method: m, result }, durationSec);
        };

        try {
            if (!method || typeof method !== 'string') {
                finish('invalid_params');
                callback?.({ ok: false, error: 'Invalid parameters: method is required' });
                return;
            }
            if ((socket.data?.clientType ?? 'user-scoped') === 'user-scoped'
                && typeof socket.data?.deviceId !== 'string'
                && isSessionControlMethod(method)) {
                finish('control_denied');
                callback?.({ ok: false, error: 'Session control requires a device identity' });
                return;
            }
            if ((socket.data?.clientType ?? 'user-scoped') === 'user-scoped'
                && typeof socket.data?.deviceId === 'string'
                && isSessionControlMethod(method)
                && await isUserSessionControlDenied(userId, socket, method)) {
                finish('control_denied');
                callback?.({ ok: false, error: 'Session control is held by another device' });
                return;
            }
            if (!isAllowedRoute(method)) {
                finish('invalid');
                callback?.({ ok: false, error: 'RPC route is not allowed' });
                return;
            }
            releaseConcurrency = inFlightCalls.acquire(socket.id);
            if (!releaseConcurrency) {
                finish('backpressure');
                callback?.({ ok: false, error: 'Too many in-flight RPC calls' });
                return;
            }

            // 1. Find the daemon socket(s) cross-replica via the adapter.
            // If the room is empty OR fetchSockets fails (peer replica
            // unresponsive — fetchRoomSockets logs and returns null) fall
            // through to the wait-for-reconnect grace window.
            const room = rpcRoom(userId, method);
            let targets = await fetchRoomSockets(io, room, RPC_LOOKUP_FETCH_TIMEOUTS_MS[0]);
            if (!targets?.length && !disconnected) {
                targets = await waitForRoomMember(io, room, RPC_RECONNECT_GRACE_MS, normalizeRpcMetricMethod(method), () => disconnected);
            }

            if (disconnected) return;
            if (!targets) {
                finish('lookup_failed');
                callback?.({ ok: false, error: 'RPC target lookup failed' });
                return;
            }
            if (targets.length === 0) {
                finish('not_available');
                callback?.({ ok: false, error: 'RPC method not available' });
                return;
            }
            if (targets.length > 1) {
                log({ module: 'websocket', level: 'warn' },
                    `Multiple sockets in ${room} (${targets.length}); refusing ambiguous dispatch`);
                finish('ambiguous_target');
                callback?.({ ok: false, error: 'RPC target is ambiguous' });
                return;
            }

            const target = targets[0];
            if (target.id === socket.id) {
                finish('self_call');
                callback?.({ ok: false, error: 'Cannot call RPC on the same socket' });
                return;
            }

            // Room lookup can wait seconds. Recheck immediately before forwarding.
            // This narrows the race; target-side authenticated fencing is still required
            // for a linearizable control transfer and protection from an untrusted relay.
            if ((socket.data?.clientType ?? 'user-scoped') === 'user-scoped'
                && isSessionControlMethod(method)
                && await isUserSessionControlDenied(userId, socket, method)) {
                finish('control_denied');
                callback?.({ ok: false, error: 'Session control is held by another device' });
                return;
            }

            // Never initiate work for a caller lost during lookup or authorization.
            if (disconnected) return;
            // 2. Single-target emit with timeout — works cross-replica via adapter.
            //
            // Race against a presence poll that aborts fast if the target leaves
            // the room. WHY: emitWithAck has no idea the target socket is dead;
            // when the daemon's pod gets killed mid-call, the cluster adapter's
            // outgoing BROADCAST request is queued waiting for a BROADCAST_ACK
            // that will never come, and the request only times out at the user-
            // set RPC_CALL_TIMEOUT_MS (30s). Heartbeat-based pod liveness
            // detection in the adapter takes ~10s and doesn't proactively
            // cancel pending broadcasts. Polling fetchSockets is the only way
            // to detect "the target socket is gone" and abort fast (~2-4s).
            //
            // Requires 2 consecutive empty polls before declaring disconnect
            // to avoid false positives from transient Redis/adapter timeouts.
            const launch = isRunnerLaunchRpc(parseRpcRoute(method)!.method);
            const ackPromise = target.timeout(launch ? RPC_LAUNCH_ACK_MS : RPC_CALL_TIMEOUT_MS)
                .emitWithAck('rpc-request', { method, params });

            let presenceAlive = true;
            let presenceTimer: ReturnType<typeof setTimeout> | undefined;
            const presencePoll = (async () => {
                let consecutiveMisses = 0;
                while (presenceAlive) {
                    await new Promise<void>(resolve => {
                        presenceTimer = setTimeout(resolve, RPC_PRESENCE_POLL_MS);
                    });
                    if (!presenceAlive) return;
                    const stillThere = await fetchRoomSockets(io, room, RPC_PRESENCE_FETCH_TIMEOUT_MS, 'presence');
                    if (!stillThere) {
                        consecutiveMisses = 0;
                        continue;
                    }
                    if (!stillThere.some(s => s.id === target.id)) {
                        consecutiveMisses++;
                        if (consecutiveMisses >= 2) {
                            throw new Error('RPC target disconnected');
                        }
                    } else {
                        consecutiveMisses = 0;
                    }
                }
            })();

            try {
                const response = await Promise.race([ackPromise, presencePoll]);
                finish('success');
                callback?.({ ok: true, result: response });
            } catch (error) {
                const errorMsg = error instanceof Error ? error.message : 'RPC call failed';
                finish(errorMsg === 'RPC target disconnected' ? 'target_disconnected' : 'timeout');
                callback?.({ ok: false, error: errorMsg });
            } finally {
                presenceAlive = false;
                clearTimeout(presenceTimer);
            }
        } catch (error) {
            finish('internal_error');
            log({ module: 'websocket', level: 'error' }, `Error in rpc-call: ${error}`);
            callback?.({ ok: false, error: 'Internal error' });
        } finally {
            releaseConcurrency?.();
        }
    });

    // Socket.IO removes the socket from all rooms
    // automatically, and the cluster adapter syncs the removal to other replicas.
}
