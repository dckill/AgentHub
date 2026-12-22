import { expect, it, vi } from 'vitest';
import { CodexAppServerClient } from './codexAppServerClient';

it.each([true, false])('recovers an automatic turn after history failures, idle hint=%s', async (hint) => {
    vi.useFakeTimers();
    try {
        const client = new CodexAppServerClient() as any;
        client._threadId = 't';
        client.runtime = { event: vi.fn(), patch: vi.fn() };
        let reads = 0;
        client.readThread = async () => {
            if (++reads <= 3) throw Error('offline');
            return { thread: { turns: [{ id: 'auto', status: 'completed' }] } };
        };
        client.handleNotification('turn/started', { threadId: 't', turn: { id: 'auto', status: 'inProgress' } });
        const done = vi.fn();
        void client.waitForAutomaticTurns().then(done);
        if (hint) client.handleNotification('thread/status/changed', { threadId: 't', status: { type: 'idle' } });
        await vi.advanceTimersByTimeAsync(hint ? 3500 : 33500);
        expect(done).not.toHaveBeenCalled();
        expect(reads).toBe(3);
        await vi.advanceTimersByTimeAsync(60000);
        expect(done).toHaveBeenCalledTimes(1);
        expect(reads).toBe(4);
    } finally {
        vi.useRealTimers();
    }
});
