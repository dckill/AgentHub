import { describe, expect, it, vi } from 'vitest';
import { SessionControlFence } from './SessionControlFence';

const state = (epoch = 1, owner: string | null = 'device-a') => ({ result: 'state', sessionId: 's1', activeDeviceId: owner, activeDeviceAt: 1, controlEpoch: epoch });
const control = (epoch = 1, deviceId = 'device-a') => ({ epoch, deviceId });
const deferred = () => { let resolve!: (value: unknown) => void; const promise = new Promise<unknown>(r => { resolve = r; }); return { promise, resolve }; };

describe('SessionControlFence', () => {
    it('rejects disconnected, missing and mismatched caller control', async () => {
        const fetch = vi.fn(async () => state()); const fence = new SessionControlFence('s1', fetch);
        expect(await fence.authorize(control())).toBe(false);
        await fence.connect();
        expect(await fence.authorize(undefined)).toBe(false);
        expect(await fence.authorize(control(1, 'other'))).toBe(false);
        expect(await fence.authorize(control())).toBe(true);
    });
    it('refreshes for every admission and never trusts a claimed larger epoch', async () => {
        const fetch = vi.fn(async () => state()); const fence = new SessionControlFence('s1', fetch);
        await fence.connect();
        expect(await fence.authorize(control(2))).toBe(false);
        fetch.mockResolvedValue(state(2, 'device-b'));
        expect(await fence.authorize(control())).toBe(false);
        expect(await fence.authorize(control(2, 'device-b'))).toBe(true);
        expect(fetch).toHaveBeenCalledTimes(4);
    });
    it('coalesces in-flight fetches without caching subsequent admission', async () => {
        const fetch = vi.fn(async () => state()); const fence = new SessionControlFence('s1', fetch); await fence.connect();
        const pending = deferred(); fetch.mockImplementationOnce(() => pending.promise as Promise<ReturnType<typeof state>>);
        const a = fence.authorize(control()); const b = fence.authorize(control()); pending.resolve(state());
        expect(await Promise.all([a,b])).toEqual([true,true]); expect(fetch).toHaveBeenCalledTimes(2);
        await fence.authorize(control()); expect(fetch).toHaveBeenCalledTimes(3);
    });
    it('late snapshots cannot undo a newer owner event', async () => {
        const pending = deferred(); const fence = new SessionControlFence('s1', () => pending.promise);
        const connecting = fence.connect(); fence.apply(state(2, 'device-b')); pending.resolve(state()); await connecting;
        expect(await fence.authorize(control())).toBe(false);
    });
    it('same-epoch conflicting owners fail closed until a newer epoch', async () => {
        const fetch = vi.fn(async () => state()); const fence = new SessionControlFence('s1', fetch); await fence.connect();
        fence.apply(state(1, 'device-b')); expect(await fence.authorize(control())).toBe(false);
        fetch.mockResolvedValue(state(2)); expect(await fence.authorize(control(2))).toBe(true);
    });
    it('disconnect while admission waits cannot authorize a previously connected owner', async () => {
        const fetch = vi.fn(async () => state()); const fence = new SessionControlFence('s1', fetch); await fence.connect();
        const pending = deferred(); fetch.mockImplementationOnce(() => pending.promise as Promise<ReturnType<typeof state>>);
        const result = fence.authorize(control()); fence.disconnect(); pending.resolve(state());
        expect(await result).toBe(false);
    });
    it('invalidates snapshots across disconnect and reconnect generations', async () => {
        const pending = deferred(); const fetch = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(state(2));
        const fence = new SessionControlFence('s1', fetch); const old = fence.connect(); fence.disconnect(); await fence.connect();
        pending.resolve(state()); await old; expect(await fence.authorize(control(2))).toBe(true);
    });
    it('times out unknown bootstrap and admission without stale-cache fallback', async () => {
        vi.useFakeTimers();
        try {
            const fetch = vi.fn(async () => state()); const fence = new SessionControlFence('s1', fetch, 25); await fence.connect();
            fetch.mockImplementation(() => new Promise(() => {})); const result = fence.authorize(control());
            await vi.advanceTimersByTimeAsync(25); expect(await result).toBe(false);
        } finally { vi.useRealTimers(); }
    });
    it('rejects malformed, foreign and not-found authority snapshots', async () => {
        for (const value of [{ ...state(), sessionId: 'other' }, { ...state(), result: 'not-found' }, { ...state(), controlEpoch: undefined }]) {
            const fence = new SessionControlFence('s1', async () => value); await fence.connect(); expect(await fence.authorize(control())).toBe(false);
        }
    });
});
