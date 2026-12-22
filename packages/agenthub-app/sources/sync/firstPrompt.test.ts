import { expect, it, vi } from 'vitest';
import { deliverFirstPrompt } from './firstPrompt';

it('preserves an unsent prompt and waits for the new session before sending it once', async () => {
    const ready = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const send = vi.fn(async () => ({ sent: false }));
    const refresh = vi.fn(async () => {});
    expect(await deliverFirstPrompt({ ready, refresh, send, current: () => true })).toBe(false);
    expect(send).toHaveBeenCalledOnce();
    expect(refresh).toHaveBeenCalledOnce();
});
it('never sends after a generation change', async () => {
    const send = vi.fn();
    expect(await deliverFirstPrompt({ ready: () => true, refresh: vi.fn(), send, current: () => false })).toBe(false);
    expect(send).not.toHaveBeenCalled();
});

it('only reuses the matching unexpired launch and ignores corrupt data', async () => {
    const { readLaunch } = await import('./firstPrompt');
    const raw = JSON.stringify({key:'k', id:'s', directory:'/repo', expires:51});
    expect(readLaunch(raw,'k',50)?.id).toBe('s');
    expect(readLaunch(raw,'other',50)).toBeNull();
    expect(readLaunch(raw,'k',51)).toBeNull();
    expect(readLaunch('{','k',50)).toBeNull();
});
