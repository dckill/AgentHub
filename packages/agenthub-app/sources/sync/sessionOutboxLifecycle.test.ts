import { describe, expect, it, vi } from 'vitest';
import { runSessionOutboxLifecycle } from './sessionOutboxLifecycle';
import type { SessionOutboxLifecycleOptions } from './sessionOutboxLifecycle';

describe('session outbox lifecycle', () => {
    it('binds batch flushes to the account generation without skipping unseen messages', async () => {
        const pending = Array.from({ length: 101 }, (_, index) => ({ localId: String(index), content: 'message' }));
        const runRequestMock = vi.fn(async <T>(_generation: number, operation: (request: { signal: AbortSignal; assertCurrent: () => void }) => Promise<T>): Promise<T> => operation({
            signal: new AbortController().signal,
            assertCurrent: vi.fn(),
        }));
        const runRequest = runRequestMock as unknown as SessionOutboxLifecycleOptions['runRequest'];
        const onRemaining = vi.fn();
        const deletePending = vi.fn();

        await runSessionOutboxLifecycle({
            generation: 8,
            pending,
            hasPending: () => pending.length > 0,
            startSend: () => new AbortController(),
            finishSend: vi.fn(),
            runRequest,
            postMessages: async batch => ({ messages: batch.map(({ localId }, seq) => ({ localId, seq })) }),
            assertCurrent: vi.fn(),
            onRemaining,
            deletePending,
            onIdle: vi.fn(async () => undefined),
            isCurrent: () => true,
            onCurrentError: vi.fn(),
            isBackground: () => false,
            onBackgroundPending: vi.fn(),
        });

        expect(runRequestMock).toHaveBeenCalledWith(8, expect.any(Function));
        expect(onRemaining).toHaveBeenCalledOnce();
        expect(pending.map(message => message.localId)).toEqual(['100']);
        expect(deletePending).not.toHaveBeenCalled();
    });

    it('reports current-account failures and always finalizes the active send', async () => {
        const error = new Error('offline');
        const onCurrentError = vi.fn();
        const finishSend = vi.fn();

        await expect(runSessionOutboxLifecycle({
            generation: 2,
            pending: [{ localId: 'm1', content: 'message' }],
            hasPending: () => true,
            startSend: () => new AbortController(),
            finishSend,
            runRequest: async (_generation, operation) => operation({
                signal: new AbortController().signal,
                assertCurrent: vi.fn(),
            }),
            postMessages: vi.fn(async () => { throw error; }),
            assertCurrent: vi.fn(),
            onRemaining: vi.fn(),
            deletePending: vi.fn(),
            onIdle: vi.fn(async () => undefined),
            isCurrent: () => true,
            onCurrentError,
            isBackground: () => false,
            onBackgroundPending: vi.fn(),
        })).rejects.toBe(error);

        expect(onCurrentError).toHaveBeenCalledOnce();
        expect(finishSend).toHaveBeenCalledOnce();
    });
});
