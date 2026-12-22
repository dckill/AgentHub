import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { downloadMachineFileViaStream } from './fileTransferSocket';

const api = vi.hoisted(() => ({
    onFileTransferChunk: vi.fn(),
    onStatusChange: vi.fn(),
    emitWithAckTimeout: vi.fn(),
    unsubscribe: vi.fn(),
}));
vi.mock('@/sync/apiSocket', () => ({ apiSocket: api }));
vi.mock('@/sync/sync', () => ({
    sync: { encryption: { getMachineEncryption: () => ({ encryptRaw: async () => 'encrypted' }) } },
}));
const input = { machineId: 'm', transferId: 't', attemptId: 'a', remotePath: '/file', offset: 0, onChunk: vi.fn() };
beforeEach(() => {
    vi.clearAllMocks();
    api.onFileTransferChunk.mockReturnValue(api.unsubscribe);
    api.onStatusChange.mockReturnValue(api.unsubscribe);
    api.emitWithAckTimeout.mockResolvedValue({ ok: true });
});
afterEach(() => vi.useRealTimers());
it('stops listening immediately on local cancellation even if no more chunks arrive', async () => {
    const controller = new AbortController();
    const promise = downloadMachineFileViaStream({ ...input, signal: controller.signal });
    controller.abort();
    const result = await Promise.race([
        promise.catch((e) => e.name),
        new Promise((resolve) => setTimeout(() => resolve('pending'), 30)),
    ]);
    expect(result).toBe('AbortError');
    expect(api.unsubscribe).toHaveBeenCalledTimes(2);
    expect(api.emitWithAckTimeout).not.toHaveBeenCalled();
});
it('does not finish on an out of order final chunk until earlier bytes arrive', async () => {
    let finished = false;
    const promise = downloadMachineFileViaStream(input).then(() => {
        finished = true;
    });
    const chunk = (offset: number) =>
        api.onFileTransferChunk.mock.calls[0][2]({
            metadata: { transferId: 't', attemptId: 'a', offset, bytesRead: 1, totalSize: 2, done: offset === 1 },
            bytes: new Uint8Array(1),
        });
    await chunk(1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(finished).toBe(false);
    await chunk(0);
    await promise;
    expect(finished).toBe(true);
});
it('fails a silent stream and releases subscriptions', async () => {
    vi.useFakeTimers();
    const result = downloadMachineFileViaStream(input).catch((error) => error.message);
    await vi.advanceTimersByTimeAsync(61000);
    expect(api.unsubscribe).toHaveBeenCalledTimes(2);
    expect(await result).toMatch(/timeout/i);
    expect(vi.getTimerCount()).toBe(0);
});
