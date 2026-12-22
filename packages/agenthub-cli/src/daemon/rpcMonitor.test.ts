import { afterEach, expect, it, vi } from 'vitest';
import { createRpcMonitor } from './rpcMonitor';

afterEach(() => { vi.useRealTimers(); });

it('recovers a still connected daemon after the fast retry budget is exhausted', async () => {
    vi.useFakeTimers();
    const retry = vi.fn();
    const monitor = createRpcMonitor(retry);
    monitor.connected();
    monitor.sent('spawn');
    await vi.advanceTimersByTimeAsync(120000);
    expect(retry).toHaveBeenCalledTimes(4);
    await vi.advanceTimersByTimeAsync(60000);
    expect(retry).toHaveBeenCalledTimes(5);
    monitor.registered('spawn');
    monitor.sent('resume');
    await vi.advanceTimersByTimeAsync(2000);
    expect(retry).toHaveBeenCalledTimes(6);
    monitor.disconnected();
    await vi.advanceTimersByTimeAsync(600000);
    expect(retry).toHaveBeenCalledTimes(6);
});

it('does not schedule another retry after a synchronous acknowledgement', async () => {
    vi.useFakeTimers();
    const retry = vi.fn(() => monitor.registered('spawn'));
    const monitor = createRpcMonitor(retry);
    monitor.connected();
    monitor.sent('spawn');
    await vi.advanceTimersByTimeAsync(40000);
    expect(retry).toHaveBeenCalledOnce();
    expect(monitor.status()).toBe('ready');
});

it('keeps a single retry scheduled if the transport throws while registering', async () => {
    vi.useFakeTimers();
    const retry = vi.fn().mockImplementationOnce(() => { throw new Error('socket rotating'); });
    const monitor = createRpcMonitor(retry);
    monitor.connected();
    monitor.sent('spawn');
    await vi.advanceTimersByTimeAsync(6000);
    expect(retry).toHaveBeenCalledTimes(2);
    monitor.registered('spawn');
    expect(monitor.status()).toBe('ready');
});
