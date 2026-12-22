import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
    task: { id: 'task-1', kind: 'upload', target: 'upload-1', attempts: 0 },
    updates: [] as Array<any>,
    updateMany: vi.fn(),
    findMany: vi.fn(),
    findUpload: vi.fn(),
    updateUpload: vi.fn(),
    transaction: vi.fn(),
}));

vi.mock('./db', () => ({ db: {
    storageCleanupTask: { findMany: state.findMany, updateMany: state.updateMany },
    attachmentUpload: { findUnique: state.findUpload, updateMany: state.updateUpload },
    $transaction: state.transaction,
} }));
vi.mock('@/utils/log', () => ({ log: vi.fn() }));

import { runStorageCleanupBatch } from './storageCleanup';

function prepareTask() {
    state.updates.length = 0;
    state.findMany.mockResolvedValue([state.task]);
    state.findUpload.mockResolvedValue({ id: 'upload-1', status: 'committed', ref: 'objects/upload-1', stagingRef: 'attachment-staging/upload-1' });
    state.updateUpload.mockResolvedValue({ count: 1 });
    state.updateMany.mockImplementation(async (input: any) => {
        state.updates.push(input);
        return { count: 1 };
    });
    state.transaction.mockImplementation(async (callback: any) => callback({
        storageCleanupTask: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
        attachmentUpload: { deleteMany: vi.fn().mockResolvedValue({ count: 1 }) },
    }));
}

afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
});

describe('storage cleanup lease heartbeat', () => {
    it('catches a rejected heartbeat, aborts the object operation, and never creates an unhandled rejection', async () => {
        prepareTask();
        let aborted = false;
        const unhandled = vi.fn();
        process.on('unhandledRejection', unhandled);
        state.updateMany.mockImplementation(async (input: any) => {
            state.updates.push(input);
            if (state.updates.length === 2) throw new Error('database unavailable');
            return { count: 1 };
        });
        const store = { remove: vi.fn((_: string, signal: AbortSignal) => new Promise<void>((_, reject) => {
            signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }, { once: true });
        })) } as any;
        vi.useFakeTimers();
        try {
            const batch = runStorageCleanupBatch(store);
            await vi.advanceTimersByTimeAsync(0);
            await vi.advanceTimersByTimeAsync(40_001);
            await batch;
            await Promise.resolve();
            expect(aborted).toBe(true);
            expect(state.transaction).not.toHaveBeenCalled();
            expect(state.updates).toHaveLength(3); // claim, rejected renewal, post-settle release
            expect(unhandled).not.toHaveBeenCalled();
        } finally {
            process.off('unhandledRejection', unhandled);
        }
    });

    it('treats a zero-count renewal as lease loss and never acknowledges another worker\'s task', async () => {
        prepareTask();
        let abortCleanup!: () => void;
        state.updateMany.mockImplementation(async (input: any) => {
            state.updates.push(input);
            return { count: state.updates.length === 2 ? 0 : 1 };
        });
        const store = { remove: vi.fn((_: string, signal: AbortSignal) => new Promise<void>((_, reject) => {
            abortCleanup = () => reject(signal.reason);
            signal.addEventListener('abort', abortCleanup, { once: true });
        })) } as any;
        vi.useFakeTimers();
        const batch = runStorageCleanupBatch(store);
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(40_001);
        await batch;
        expect(state.transaction).not.toHaveBeenCalled();
        expect(state.updates[2].where).toEqual({ id: 'task-1', leaseToken: expect.any(String) });
    });

    it('keeps the failed-heartbeat lease in flight until a slow object operation settles', async () => {
        prepareTask();
        let finish!: () => void;
        let aborted = false;
        state.updateMany.mockImplementation(async (input: any) => {
            state.updates.push(input);
            if (state.updates.length === 2) throw new Error('heartbeat database unavailable');
            return { count: 1 };
        });
        const store = { remove: vi.fn((_: string, signal: AbortSignal) => new Promise<void>(resolve => {
            finish = resolve;
            signal.addEventListener('abort', () => { aborted = true; }, { once: true });
        })) } as any;
        vi.useFakeTimers();
        const first = runStorageCleanupBatch(store);
        await vi.advanceTimersByTimeAsync(40_001);
        await first; // deadline returns while the aborted object call remains inFlight
        expect(aborted).toBe(true);
        expect(state.updates).toHaveLength(2); // claim + failed renewal; no premature release
        await runStorageCleanupBatch(store);
        expect(store.remove).toHaveBeenCalledTimes(1);
        expect(state.updates).toHaveLength(2);
        finish();
        await vi.advanceTimersByTimeAsync(0);
        expect(state.transaction).not.toHaveBeenCalled();
        expect(state.updates[2].where).toEqual({ id: 'task-1', leaseToken: expect.any(String) });
    });

    it('renews an owned lease and acknowledges only after the cleanup finishes', async () => {
        prepareTask();
        let finish!: () => void;
        const store = { remove: vi.fn(() => new Promise<void>(resolve => { finish = resolve; })) } as any;
        vi.useFakeTimers();
        const batch = runStorageCleanupBatch(store);
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(40_001);
        expect(state.updates).toHaveLength(2);
        expect(state.transaction).not.toHaveBeenCalled();
        finish();
        await batch;
        await vi.advanceTimersByTimeAsync(0);
        expect(state.transaction).toHaveBeenCalledTimes(1);
    });
});
