import { expect, it, vi } from 'vitest';
import { SnapshotRetry } from './snapshotRetry';

it('coalesces failed refreshes and cancels pending recovery on success or logout', () => {
    vi.useFakeTimers();
    try {
        const retry = new SnapshotRetry();
        const fetch = vi.fn();
        retry.schedule(fetch);
        retry.schedule(fetch);
        expect(fetch).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1000);
        expect(fetch).toHaveBeenCalledOnce();
        retry.schedule(fetch);
        vi.advanceTimersByTime(1000);
        expect(fetch).toHaveBeenCalledOnce();
        retry.reset();
        vi.runAllTimers();
        expect(fetch).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
});
