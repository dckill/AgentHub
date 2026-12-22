import { db } from '@/storage/db';
import type { SessionControlResponse, SessionControlState } from '@artsum/agenthub-wire';
import type { Server } from 'socket.io';

type SessionRow = {
    runnerEpoch?: number;
    id: string;
    activeDeviceId: string | null;
    controlEpoch: number;
    activeDeviceAt: Date | null;
};

function toState(session: SessionRow): SessionControlState {
    return {
        sessionId: session.id,
        controlEpoch: session.controlEpoch ?? 0,
        activeDeviceId: session.activeDeviceId,
        activeDeviceAt: session.activeDeviceAt?.getTime() ?? null,
    };
}

function result(result: SessionControlResponse['result'], state: SessionControlState): SessionControlResponse {
    return { ...state, result };
}

export async function getSessionControl(accountId: string, sessionId: string): Promise<SessionControlState & { runnerEpoch?: number; result?: 'state' | 'not-found' }> {
    const session = await db.session.findFirst({
        where: { id: sessionId, accountId },
        select: { id: true, runnerEpoch: true, activeDeviceId: true, activeDeviceAt: true, controlEpoch: true },
    }) as SessionRow | null;
    if (!session) {
        return { sessionId, activeDeviceId: null, activeDeviceAt: null, controlEpoch: 0, result: 'not-found' };
    }
    return { ...toState(session), runnerEpoch: session.runnerEpoch, result: 'state' };
}

export async function claimSessionControl(
    accountId: string,
    sessionId: string,
    deviceId: string,
    now = Date.now(),
): Promise<SessionControlResponse> {
    const session = await db.session.findFirst({
        where: { id: sessionId, accountId },
        select: { id: true, activeDeviceId: true, activeDeviceAt: true, controlEpoch: true },
    }) as SessionRow | null;
    if (!session) {
        return result('not-found', { sessionId, activeDeviceId: null, activeDeviceAt: null, controlEpoch: 0 });
    }

    if (session.activeDeviceId && session.activeDeviceId !== deviceId) {
        return result('occupied', toState(session));
    }

    if (session.activeDeviceId === deviceId) return result('granted', toState(session));
    const controlEpoch = session.controlEpoch ?? 0;
    const activeDeviceAt = new Date(now);
    const updated = await db.session.updateMany({
        where: {
            id: sessionId,
            accountId,
            activeDeviceId: null,
            controlEpoch,
        },
        data: { activeDeviceId: deviceId, activeDeviceAt, controlEpoch: { increment: 1 } },
    });

    if (updated.count === 0) {
        const latest = await getSessionControl(accountId, sessionId);
        if (latest.activeDeviceId === deviceId) return result('granted', latest);
        return result(latest.result === 'not-found' ? 'not-found' : 'occupied', latest);
    }

    return result('granted', { sessionId, activeDeviceId: deviceId, activeDeviceAt: now, controlEpoch: (session.controlEpoch ?? 0) + 1 });
}

export async function releaseSessionControl(
    accountId: string,
    sessionId: string,
    deviceId: string,
    now = Date.now(),
    expectedEpoch?: number,
): Promise<SessionControlResponse> {
    const session = await db.session.findFirst({
        where: { id: sessionId, accountId },
        select: { id: true, activeDeviceId: true, activeDeviceAt: true, controlEpoch: true },
    }) as SessionRow | null;
    if (!session) {
        return result('not-found', { sessionId, activeDeviceId: null, activeDeviceAt: null, controlEpoch: 0 });
    }
    if (session.activeDeviceId !== deviceId
        || (expectedEpoch !== undefined && expectedEpoch !== (session.controlEpoch ?? 0))) {
        return result('occupied', toState(session));
    }

    const updated = await db.session.updateMany({
        where: { id: sessionId, accountId, activeDeviceId: deviceId, controlEpoch: session.controlEpoch ?? 0 },
        data: { activeDeviceId: null, activeDeviceAt: new Date(now), controlEpoch: { increment: 1 } },
    });
    if (updated.count === 0) {
        const latest = await getSessionControl(accountId, sessionId);
        return result(latest.result === 'not-found' ? 'not-found' : 'occupied', latest);
    }
    return result('released', { sessionId, activeDeviceId: null, activeDeviceAt: now, controlEpoch: (session.controlEpoch ?? 0) + 1 });
}

export async function canControlSession(
    accountId: string,
    sessionId: string,
    deviceId: string | undefined,
): Promise<boolean> {
    const state = await getSessionControl(accountId, sessionId);
    return state.result !== 'not-found' && (!state.activeDeviceId || state.activeDeviceId === deviceId);
}

export type DisconnectedSessionControlState = SessionControlState;

/**
 * Release controls after a user-scoped device has really disappeared.
 * A short grace window is applied by createControlRecovery
 * so a Socket.IO reconnect does not cause a needless ownership flicker.
 */
export async function releaseDisconnectedDeviceControl(params: {
    io: Pick<Server, 'in'>;
    accountId: string;
    deviceId: string;
    socketId?: string;
    isCurrent?: () => boolean;
    now?: number;
}): Promise<DisconnectedSessionControlState[]> {
    // Freeze eligible owner generations before the potentially delayed socket
    // snapshot, so a reconnect/reclaim during that lookup is never captured.
    const candidates = await db.session.findMany({
        where: { accountId: params.accountId, activeDeviceId: params.deviceId },
        select: { id: true, controlEpoch: true },
    });
    if (!candidates.length) return [];
    const room = `user:${params.accountId}:user-scoped`;
    const sockets = await params.io.in(room).fetchSockets();
    const hasReplacementConnection = sockets.some((socket) => (
        socket.id !== params.socketId
        && socket.data?.clientType === 'user-scoped'
        && socket.data?.deviceId === params.deviceId
    ));
    if (hasReplacementConnection) {
        return [];
    }

    const releasedAt = params.now ?? Date.now();
    const states: DisconnectedSessionControlState[] = [];
    // CAS each observed epoch, so a release/reclaim by the same device cannot
    // be released by an older disconnect cleanup (the ABA case).
    for (const candidate of candidates) {
        if (params.isCurrent && !params.isCurrent()) break;
        const controlEpoch = candidate.controlEpoch ?? 0;
        const updated = await db.session.updateMany({
            where: { id: candidate.id, accountId: params.accountId, activeDeviceId: params.deviceId, controlEpoch },
            data: { activeDeviceId: null, activeDeviceAt: new Date(releasedAt), controlEpoch: { increment: 1 } },
        });
        if (updated.count === 1) states.push({
            sessionId: candidate.id, activeDeviceId: null,
            activeDeviceAt: releasedAt, controlEpoch: controlEpoch + 1,
        });
    }
    return states;
}

// Disconnect timers are process-local. Rediscovery also covers a server
// restart or a lost replica whose device never produced a disconnect event.
export function createControlRecovery(
    io: Pick<Server, 'in'>,
    onReleased: (accountId: string, state: SessionControlState) => void,
    graceMs = 5000,
) {
    const pending = new Map<string, NodeJS.Timeout>();
    let closed = false;
    function cancel(key: string) {
        clearTimeout(pending.get(key));
        pending.delete(key);
    }
    function schedule(key: string, delay: number, run: (current: () => boolean) => Promise<void>, retries = 2) {
        if (closed || pending.has(key)) return;
        const current = () => pending.get(key) === timer;
        const timer = setTimeout(async () => {
            try {
                await run(current);
            } catch {
                // An unavailable socket adapter is not evidence of absence.
                if (current() && retries > 0) {
                    pending.delete(key);
                    schedule(key, graceMs, run, retries - 1);
                } else if (current()) {
                    console.warn('[session-control] Presence recovery failed');
                }
            } finally {
                if (current()) pending.delete(key);
            }
        }, delay);
        timer.unref?.();
        pending.set(key, timer);
    }

    function watch(accountId: string, deviceId: string) {
        schedule(JSON.stringify([accountId, deviceId]), graceMs, async isCurrent => {
            const states = await releaseDisconnectedDeviceControl({ io, accountId, deviceId, isCurrent });
            for (const state of states) onReleased(accountId, state);
        });
    }
    function discover(accountId: string) {
        // Coalesce a wave of reconnects. Only absent owners enter the grace window.
        schedule(JSON.stringify([accountId]), 100, async current => {
            const rows = await db.session.findMany({
                where: { accountId, activeDeviceId: { not: null } },
                select: { activeDeviceId: true },
                distinct: ['activeDeviceId'],
            });
            if (!rows.length || !current()) return;
            const sockets = await io.in(`user:${accountId}:user-scoped`).fetchSockets();
            if (!current()) return;
            const online = new Set(sockets.map(socket => socket.data?.deviceId));
            for (const { activeDeviceId } of rows) {
                if (activeDeviceId && !online.has(activeDeviceId)) watch(accountId, activeDeviceId);
            }
        });
    }
    return {
        discover,
        connected(accountId: string, deviceId?: string) {
            if (deviceId) cancel(JSON.stringify([accountId, deviceId]));
            discover(accountId);
        },
        disconnected(accountId: string, deviceId: string) {
            cancel(JSON.stringify([accountId, deviceId]));
            watch(accountId, deviceId);
        },
        close() {
            closed = true;
            for (const key of pending.keys()) cancel(key);
        },
    };
}
