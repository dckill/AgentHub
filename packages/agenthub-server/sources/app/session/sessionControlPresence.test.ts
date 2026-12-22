import { beforeEach, describe, expect, it, vi } from 'vitest';

const { db } = vi.hoisted(() => ({
    db: {
        session: {
            findMany: vi.fn(),
            updateMany: vi.fn(),
        },
    },
}));

vi.mock('@/storage/db', () => ({ db }));

import { createControlRecovery, releaseDisconnectedDeviceControl } from './sessionControl';

describe('session control disconnect recovery', () => {
    beforeEach(() => vi.clearAllMocks());

    it('keeps ownership while another socket from the same device is connected', async () => {
        db.session.findMany.mockResolvedValue([{ id: 's1', controlEpoch: 1 }]);
        const io = { in: vi.fn(() => ({ fetchSockets: vi.fn(async () => [
            { id: 'socket-b', data: { clientType: 'user-scoped', deviceId: 'device-a' } },
        ]) })) };

        await expect(releaseDisconnectedDeviceControl({
            io: io as any,
            accountId: 'u1',
            deviceId: 'device-a',
            socketId: 'socket-a',
        })).resolves.toEqual([]);
        expect(db.session.updateMany).not.toHaveBeenCalled();
    });

    it('releases observed epochs and does not release a reclaimed session', async () => {
        const io = { in: vi.fn(() => ({ fetchSockets: vi.fn(async () => []) })) };
        db.session.findMany.mockResolvedValue([{ id: 's1', controlEpoch: 3 }, { id: 's2', controlEpoch: 8 }]);
        db.session.updateMany.mockResolvedValueOnce({ count: 1 }).mockResolvedValueOnce({ count: 0 });
        await expect(releaseDisconnectedDeviceControl({ io: io as any, accountId: 'u1', deviceId: 'device-a', now: 10 }))
            .resolves.toEqual([{ sessionId: 's1', activeDeviceId: null, activeDeviceAt: 10, controlEpoch: 4 }]);
        expect(db.session.updateMany).toHaveBeenNthCalledWith(2, expect.objectContaining({
            where: { id: 's2', accountId: 'u1', activeDeviceId: 'device-a', controlEpoch: 8 },
            data: expect.objectContaining({ controlEpoch: { increment: 1 } }),
        }));
    });
});

describe('control recovery across restarts', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        vi.useFakeTimers();
        db.session.findMany.mockResolvedValue([{ id: 's', activeDeviceId: 'a', controlEpoch: 4 }]);
        db.session.updateMany.mockResolvedValue({ count: 1 });
        return () => { vi.useRealTimers(); };
    });

    it('coalesces discovery and retries a failed presence lookup without releasing early', async () => {
        const fetchSockets = vi.fn().mockRejectedValueOnce(new Error('unavailable')).mockResolvedValue([]);
        const notify = vi.fn();
        const recovery = createControlRecovery({ in: () => ({ fetchSockets }) } as any, notify);
        for (let i = 0; i < 20; i++) recovery.connected('u', 'other');
        await vi.advanceTimersByTimeAsync(100);
        expect(fetchSockets).toHaveBeenCalledOnce();
        await vi.advanceTimersByTimeAsync(9999);
        expect(db.session.updateMany).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(notify).toHaveBeenCalledWith('u', expect.objectContaining({ sessionId: 's', controlEpoch: 5 }));
        expect(notify).toHaveBeenCalledOnce();
        recovery.close();
    });

    it('ignores a stale in-flight lookup if the owner reconnected and disconnected again', async () => {
        let resolve!: (sockets: never[]) => void;
        const fetchSockets = vi.fn().mockImplementationOnce(() => new Promise(done => { resolve = done; }))
            .mockResolvedValue([]);
        const recovery = createControlRecovery({ in: () => ({ fetchSockets }) } as any, vi.fn());
        recovery.disconnected('u', 'a');
        await vi.advanceTimersByTimeAsync(5000);
        recovery.connected('u', 'a');
        recovery.disconnected('u', 'a');
        resolve([]);
        await vi.advanceTimersByTimeAsync(4999);
        expect(db.session.updateMany).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(1);
        expect(db.session.updateMany).toHaveBeenCalledOnce();
        recovery.disconnected('u', 'a');
        recovery.close();
        await vi.advanceTimersByTimeAsync(6000);
        expect(db.session.updateMany).toHaveBeenCalledOnce();
    });
});
