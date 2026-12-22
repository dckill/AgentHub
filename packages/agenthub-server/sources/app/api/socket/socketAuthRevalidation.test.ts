import { describe, expect, it, vi } from 'vitest';
import { startSocketAuthRevalidation } from './socketAuthRevalidation';

describe('startSocketAuthRevalidation', () => {
    it('keeps only one verification in flight and resumes after it settles', async () => {
        let tick: (() => void) | undefined;
        let resolveVerification: ((value: unknown) => void) | undefined;
        const verifyToken = vi.fn(() => new Promise((resolve) => { resolveVerification = resolve; }));
        const disconnect = vi.fn();
        const stop = startSocketAuthRevalidation({
            token: 'token-1', verifyToken, disconnect,
            setInterval: (callback) => { tick = callback; return 1 as any; },
            clearInterval: vi.fn(),
        });
        tick?.();
        tick?.();
        tick?.();
        expect(verifyToken).toHaveBeenCalledTimes(1);
    resolveVerification?.({ userId: 'user-1' });
    await Promise.resolve();
    await Promise.resolve();
    tick?.();
        expect(verifyToken).toHaveBeenCalledTimes(2);
    resolveVerification?.(null);
    await Promise.resolve();
    await Promise.resolve();
    expect(disconnect).toHaveBeenCalledOnce();
        stop();
    });

    it('ignores a stale verification result after cleanup', async () => {
        let tick: (() => void) | undefined;
        let resolveVerification: ((value: unknown) => void) | undefined;
        const disconnect = vi.fn();
        const stop = startSocketAuthRevalidation({
            token: 'token-1',
            verifyToken: () => new Promise((resolve) => { resolveVerification = resolve; }),
            disconnect,
            setInterval: (callback) => { tick = callback; return 1 as any; },
            clearInterval: vi.fn(),
        });
        tick?.();
        stop();
        resolveVerification?.(null);
        await Promise.resolve();
        expect(disconnect).not.toHaveBeenCalled();
    });

    it('disconnects an established socket after its token is revoked', async () => {
        let tick: (() => void) | undefined;
        const clearInterval = vi.fn();
        const disconnect = vi.fn();

        startSocketAuthRevalidation({
            token: 'token-1',
            verifyToken: vi.fn(async () => null),
            disconnect,
            intervalMs: 15000,
            setInterval: (callback) => {
                tick = callback;
                return 1 as unknown as ReturnType<typeof setInterval>;
            },
            clearInterval,
        });

        tick?.();
        await Promise.resolve();

    await Promise.resolve();
    expect(disconnect).toHaveBeenCalledWith(true);
        expect(clearInterval).toHaveBeenCalledWith(1);
    });

    it('fails closed on verifier errors and stops future checks on cleanup', async () => {
        let tick: (() => void) | undefined;
        const clearInterval = vi.fn();
        const disconnect = vi.fn();
        const verifyToken = vi.fn(async () => {
            throw new Error('database unavailable');
        });

        const stop = startSocketAuthRevalidation({
            token: 'token-1',
            verifyToken,
            disconnect,
            intervalMs: 15000,
            setInterval: (callback) => {
                tick = callback;
                return 2 as unknown as ReturnType<typeof setInterval>;
            },
            clearInterval,
        });

        stop();
        expect(clearInterval).toHaveBeenCalledWith(2);

        tick?.();
        await Promise.resolve();
        expect(verifyToken).not.toHaveBeenCalled();
        expect(disconnect).not.toHaveBeenCalled();
    });

    it('fails closed when a verifier never settles and releases the in-flight check', async () => {
        vi.useFakeTimers();
        try {
            let tick: (() => void) | undefined;
            const disconnect = vi.fn();
            const verifyToken = vi.fn(() => new Promise<never>(() => undefined));
            startSocketAuthRevalidation({
                token: 'token-1', verifyToken, disconnect, timeoutMs: 25,
                setInterval: (callback) => { tick = callback; return 3 as unknown as ReturnType<typeof setInterval>; },
                clearInterval: vi.fn(),
            });
            tick?.();
            await vi.advanceTimersByTimeAsync(25);
            expect(disconnect).toHaveBeenCalledWith(true);
            expect(verifyToken).toHaveBeenCalledTimes(1);
        } finally {
            vi.useRealTimers();
        }
    });
});
