import { describe, expect, it, vi } from 'vitest';
import { runCodexSendTurnAndWait } from './codexSendTurnAndWait';

describe('runCodexSendTurnAndWait', () => {
    it('waits for a prior interrupt before starting the next turn', async () => {
        const events: string[] = [];
        let resolveInterrupt!: () => void;
        const interrupt = new Promise<void>((resolve) => { resolveInterrupt = resolve; });
        const sendTurn = vi.fn(async () => { events.push('send'); throw new Error('after interrupt'); });
        const result = runCodexSendTurnAndWait({
            pendingInterrupt: interrupt,
            timeoutMs: 1000,
            setPendingTurn: vi.fn(),
            clearPendingTurn: vi.fn(),
            resolveOnTimeout: vi.fn(),
            sendTurn: async () => { events.push('send'); await sendTurn(); },
        });

        await Promise.resolve();
        expect(events).toEqual([]);
        resolveInterrupt();
        // The helper yields once so stale notifications can be consumed first.
        await expect(result).rejects.toThrow();
    });

    it('clears the pending turn when sendTurn fails', async () => {
        const clearPendingTurn = vi.fn();
        const error = new Error('send failed');

        await expect(runCodexSendTurnAndWait({
            pendingInterrupt: null,
            timeoutMs: 1000,
            setPendingTurn: vi.fn(),
            clearPendingTurn,
            resolveOnTimeout: vi.fn(),
            sendTurn: async () => { throw error; },
        })).rejects.toBe(error);
        expect(clearPendingTurn).toHaveBeenCalledOnce();
    });

    it('returns the terminal completion result and clears the waiter', async () => {
        let resolvePending!: (result: { aborted: boolean; reason?: 'timeout' | 'interrupt' | 'backend-failure' }) => void;
        const clearPendingTurn = vi.fn();
        const resultPromise = runCodexSendTurnAndWait({
            pendingInterrupt: null,
            timeoutMs: 1000,
            setPendingTurn: (resolve) => { resolvePending = resolve; },
            clearPendingTurn,
            resolveOnTimeout: vi.fn(),
            sendTurn: async () => undefined,
        });

        resolvePending({ aborted: false });
        await expect(resultPromise).resolves.toEqual({ aborted: false });
        expect(clearPendingTurn).not.toHaveBeenCalled();
    });
});

it('retains the terminal interrupt when disconnect also rejects the outstanding start', async () => {
    let finish!: (result: { aborted: boolean; reason: 'interrupt' }) => void;
    let fail!: (error: Error) => void;
    const clear = vi.fn();
    const result = runCodexSendTurnAndWait({
        pendingInterrupt: null, setPendingTurn: resolve => { finish = resolve; },
        clearPendingTurn: clear, resolveOnTimeout: vi.fn(),
        sendTurn: () => new Promise((_, reject) => { fail = reject; }),
    });
    fail(new Error('disconnected'));
    finish({ aborted: true, reason: 'interrupt' });
    await expect(result).resolves.toEqual({ aborted: true, reason: 'interrupt' });
    expect(clear).not.toHaveBeenCalled();
});

it('can settle a timeout even when turn/start never responds', async () => {
    vi.useFakeTimers();
    try {
        let finish!: (result: { aborted: boolean; reason: 'timeout' }) => void;
        const settled = vi.fn();
        const result = runCodexSendTurnAndWait({
            pendingInterrupt: null, timeoutMs: 10,
            setPendingTurn: resolve => { finish = resolve; },
            clearPendingTurn: vi.fn(), resolveOnTimeout: () => finish({ aborted: true, reason: 'timeout' }),
            sendTurn: () => new Promise(() => {}),
        }).then(settled);
        await vi.advanceTimersByTimeAsync(15);
        expect(settled).toHaveBeenCalledWith({ aborted: true, reason: 'timeout' });
        await result;
    } finally { vi.useRealTimers(); }
});
