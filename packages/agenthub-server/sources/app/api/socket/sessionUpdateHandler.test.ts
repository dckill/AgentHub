import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db, activityCache, canControlSession } = vi.hoisted(() => ({
    db: { session: { findUnique: vi.fn(), update: vi.fn(), updateMany: vi.fn() } },
    activityCache: { hasRecentSessionHeartbeat: vi.fn(), resumeSessionUpdates: vi.fn(), invalidateSession: vi.fn(), clearSessionUpdates: vi.fn(), isSessionValid: vi.fn(), queueSessionUpdate: vi.fn() },
    canControlSession: vi.fn(),
}));

vi.mock('@/storage/db', () => ({ db }));
vi.mock('@/app/presence/sessionCache', () => ({ activityCache }));
vi.mock('@/app/session/sessionControl', () => ({ canControlSession }));
vi.mock('@/app/monitoring/metrics2', () => ({
    getMetricsLabelsFromSocket: vi.fn(() => ({})),
    sessionAliveEventsCounter: { inc: vi.fn() },
    websocketEventsCounter: { inc: vi.fn() },
}));
vi.mock('@/app/events/eventRouter', () => ({
    buildNewMessageUpdate: vi.fn(),
    buildSessionActivityEphemeral: vi.fn(() => ({ type: 'session-activity' })),
    buildUpdateSessionUpdate: vi.fn(),
    eventRouter: { emitEphemeral: vi.fn(), emitUpdate: vi.fn() },
}));
vi.mock('@/app/session/messageAppend', () => ({ appendEncryptedSessionMessages: vi.fn() }));
vi.mock('@/storage/seq', () => ({ allocateUserSeq: vi.fn(async () => 1) }));
vi.mock('@/utils/lock', () => ({ AsyncLock: class { async inLock(fn: () => Promise<void>) { await fn(); } } }));
vi.mock('@/utils/log', () => ({ log: vi.fn() }));
vi.mock('@/utils/randomKeyNaked', () => ({ randomKeyNaked: vi.fn(() => 'update-id') }));

import { sessionUpdateHandler } from './sessionUpdateHandler';

describe('sessionUpdateHandler archive lifecycle', () => {
    beforeEach(() => vi.clearAllMocks());

    it('invalidates the activity cache after session-end deactivates the row', async () => {
        const handlers: Record<string, Function> = {};
        const socket = { id: 'socket-1', on: vi.fn((event: string, handler: Function) => { handlers[event] = handler; }) };
        db.session.findUnique.mockResolvedValue({ id: 's1', accountId: 'u1', controlEpoch: 5, lastActiveAt: new Date(0) });
        db.session.updateMany.mockResolvedValue({ count: 1 });
        const callback = vi.fn();
        canControlSession.mockResolvedValueOnce(true);
        const now = Date.now();

        sessionUpdateHandler('u1', socket as any, { connectionType: 'user-scoped' } as any);
        await handlers['session-end']({ sid: 's1', time: now }, callback);

        expect(db.session.updateMany).toHaveBeenCalledWith({
            where: { id: 's1', accountId: 'u1', controlEpoch: 5, lastActiveAt: { lte: new Date(now) } },
            data: { runnerEpoch: { increment: 1 }, lastActiveAt: new Date(now), active: false, thinking: false, thinkingAt: new Date(now) },
        });
        expect(activityCache.clearSessionUpdates).toHaveBeenCalledWith('s1');
        expect(callback).toHaveBeenCalledWith({ result: 'success' });
    });

    it('callbacks an error when update-metadata targets a missing session', async () => {
        const handlers: Record<string, Function> = {};
        const socket = { id: 'socket-1', on: vi.fn((event: string, handler: Function) => { handlers[event] = handler; }) };
        db.session.findUnique.mockResolvedValueOnce(null);
        const callback = vi.fn();

        sessionUpdateHandler('u1', socket as any, { connectionType: 'machine-scoped' } as any);
        await handlers['update-metadata']({ sid: 'missing', metadata: 'encrypted', expectedVersion: 0 }, callback);

        expect(callback).toHaveBeenCalledWith({ result: 'error' });
    });

    it('does not let an observer device write session-alive state', async () => {
        const handlers: Record<string, Function> = {};
        const socket = { id: 'socket-observer', on: vi.fn((event: string, handler: Function) => { handlers[event] = handler; }) };
        canControlSession.mockResolvedValue(false);
        activityCache.isSessionValid.mockResolvedValue(true);

        sessionUpdateHandler('u1', socket as any, {
            connectionType: 'user-scoped',
            deviceId: 'observer-device',
        } as any);
        await handlers['session-alive']({ sid: 's1', time: Date.now(), thinking: true });

        expect(canControlSession).toHaveBeenCalledWith('u1', 's1', 'observer-device');
        expect(activityCache.isSessionValid).not.toHaveBeenCalled();
        expect(activityCache.queueSessionUpdate).not.toHaveBeenCalled();
    });

    it('ignores malformed session-alive thinking values', async () => {
        const handlers: Record<string, Function> = {};
        const socket = { id: 'socket-controller', on: vi.fn((event: string, handler: Function) => { handlers[event] = handler; }) };
        canControlSession.mockResolvedValue(true);
        activityCache.isSessionValid.mockResolvedValue(true);

        sessionUpdateHandler('u1', socket as any, {
            connectionType: 'user-scoped',
            deviceId: 'controller-device',
        } as any);
        await handlers['session-alive']({ sid: 's1', time: Date.now(), thinking: 'false' });

        expect(activityCache.queueSessionUpdate).not.toHaveBeenCalled();
    });

    it('records valid app-state changes only for user-scoped sockets', async () => {
        const handlers: Record<string, Function> = {};
        const socket = { id: 'socket-controller', data: {}, on: vi.fn((event: string, handler: Function) => { handlers[event] = handler; }) };

        sessionUpdateHandler('u1', socket as any, { connectionType: 'user-scoped' } as any);
        await handlers['app-state']({ state: 'background' });
        expect(socket.data).toMatchObject({ appState: 'background' });

        await handlers['app-state']({ state: 'invalid' });
        expect(socket.data).toMatchObject({ appState: 'background' });
    });

    it('does not let machine-scoped sockets publish UI app-state', async () => {
        const handlers: Record<string, Function> = {};
        const socket = { id: 'socket-machine', data: {}, on: vi.fn((event: string, handler: Function) => { handlers[event] = handler; }) };

        sessionUpdateHandler('u1', socket as any, { connectionType: 'machine-scoped' } as any);
        await handlers['app-state']({ state: 'active' });
        expect(socket.data).toEqual({});
    });
});

it('does not broadcast activity if the session stopped while validating the heartbeat', async () => {
    const { eventRouter } = await import('@/app/events/eventRouter');
    vi.clearAllMocks();
    const handlers: Record<string, Function> = {};
    const socket = { on: (name: string, fn: Function) => { handlers[name] = fn; } };
    sessionUpdateHandler('u1', socket as any, { connectionType: 'machine-scoped' } as any);
    activityCache.isSessionValid.mockResolvedValue(true);
    activityCache.queueSessionUpdate.mockReturnValue(false);
    await handlers['session-alive']({ sid: 's1', time: Date.now(), thinking: true });
    expect(activityCache.queueSessionUpdate).toHaveBeenCalledOnce();
    expect(eventRouter.emitEphemeral).not.toHaveBeenCalled();
});

describe('runner ownership and lifecycle transitions', () => {
    function setup() {
        vi.clearAllMocks();
        const handlers: Record<string, Function> = {};
        sessionUpdateHandler('u1', { on: (name: string, fn: Function) => { handlers[name] = fn; } } as any,
            { connectionType: 'session-scoped', sessionId: 's1' } as any);
        db.session.findUnique.mockResolvedValue({ id: 's1', active: true, metadataVersion: 4, lastActiveAt: new Date(1) });
        db.session.updateMany.mockResolvedValue({ count: 1 });
        activityCache.hasRecentSessionHeartbeat.mockReturnValue(false);
        return handlers;
    }

    it('reactivates only an explicit resume in the versioned metadata write', async () => {
        const handlers = setup();
        const data = { sid: 's1', expectedVersion: 4, metadata: 'encrypted' };
        await handlers['update-metadata'](data, vi.fn());
        expect(db.session.updateMany.mock.calls[0][0].data).not.toHaveProperty('active');
        const legacy = vi.fn();
        await handlers['update-metadata']({ ...data, resume: true }, legacy);
        expect(legacy).toHaveBeenCalledWith({result:'stale-runner'});
        expect(db.session.updateMany).toHaveBeenCalledOnce();
        await handlers['update-metadata']({ ...data, resume: true, runnerEpoch: 0 }, vi.fn());
        expect(db.session.updateMany.mock.calls[1][0]).toMatchObject({
            where: { id: 's1', metadataVersion: 4 },
            data: { active: true, thinking: false, lastActiveAt: expect.any(Date), metadataVersion: 5 },
        });
        expect(activityCache.resumeSessionUpdates).toHaveBeenCalledOnce();
    });

    it('blocks runner updates targeting another session', async () => {
        const handlers = setup();
        const reply = vi.fn();
        await handlers['session-end']({ sid: 'other', time: Date.now() }, reply);
        expect(reply).toHaveBeenCalledWith({ result: 'control-denied' });
        await handlers['session-alive']({ sid: 'other', time: Date.now() });
        expect(activityCache.isSessionValid).not.toHaveBeenCalled();
    });

    it('discards a delayed end after a newer heartbeat without deactivating the session', async () => {
        const handlers = setup();
        activityCache.hasRecentSessionHeartbeat.mockReturnValue(true);
        const reply = vi.fn();
        await handlers['session-end']({ sid: 's1', time: Date.now() - 100 }, reply);
        expect(activityCache.clearSessionUpdates).not.toHaveBeenCalled();
        expect(reply).toHaveBeenCalledWith({ result: 'success' });
    });

    it('releases the heartbeat block if a resume wins the conditional end write', async () => {
        const handlers = setup();
        db.session.updateMany.mockResolvedValueOnce({ count: 0 });
        const { eventRouter } = await import('@/app/events/eventRouter');
        await handlers['session-end']({ sid: 's1', time: Date.now() }, vi.fn());
        expect(activityCache.resumeSessionUpdates).toHaveBeenCalledWith('s1');
        expect(eventRouter.emitEphemeral).not.toHaveBeenCalled();
    });
});

describe('session write fencing', () => {
    it.each(['metadata', 'agentState'] as const)('returns the committed %s on a compare-and-set conflict', async field => {
        const handlers: Record<string, Function> = {};
        sessionUpdateHandler('u', { on: (name: string, fn: Function) => { handlers[name] = fn; } } as any,
            { connectionType: 'user-scoped', deviceId: 'device' } as any);
        const event = field === 'metadata' ? 'update-metadata' : 'update-state';
        for (const changedOwner of [false, true]) {
            canControlSession.mockResolvedValueOnce(true);
            db.session.findUnique.mockResolvedValueOnce({ controlEpoch: 1, [field + 'Version']: 2 })
                .mockResolvedValueOnce({ controlEpoch: changedOwner ? 3 : 1, [field + 'Version']: 3, [field]: 'winner' });
            db.session.updateMany.mockResolvedValueOnce({ count: 0 });
            const ack = vi.fn();
            await handlers[event]({ sid: 's', expectedVersion: 2, [field]: 'loser' }, ack);
            expect(db.session.updateMany).toHaveBeenLastCalledWith(expect.objectContaining({
                where: { accountId: 'u', id: 's', controlEpoch: 1, [field + 'Version']: 2 },
            }));
            expect(ack).toHaveBeenCalledWith(changedOwner ? { result: 'control-denied' }
                : { result: 'version-mismatch', version: 3, [field]: 'winner' });
        }
    });
});

it('drops a heartbeat whose runner disconnected during validation', async () => {
    const handlers: Record<string, Function> = {};
    const socket = { disconnected: false, on: (name: string, fn: Function) => { handlers[name] = fn; } };
    sessionUpdateHandler('u', socket as any, { connectionType: 'session-scoped', sessionId: 's' } as any);
    activityCache.isSessionValid.mockImplementationOnce(async () => { socket.disconnected = true; return true; });
    activityCache.queueSessionUpdate.mockClear();
    await handlers['session-alive']({ sid: 's', time: Date.now(), thinking: true });
    expect(activityCache.queueSessionUpdate).not.toHaveBeenCalled();
});
