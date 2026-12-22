import { describe, expect, it, vi } from 'vitest';

import { flushOutboxBatch, type OutboxMessage, type OutboxFlushResponse } from './outboxFlush';

const message = (localId: string): OutboxMessage => ({ localId, content: `content-${localId}` });

describe('flushOutboxBatch', () => {
    it('posts the snapshot, removes only sent messages, without mutating receive state', async () => {
        const pending = [message('first'), message('second')];
        const batch = pending.slice();
        const controller = new AbortController();
        const postMessages = vi.fn().mockResolvedValue({ messages: [{ seq: 8, localId: 'first' }, { seq: 12, localId: 'second' }] } satisfies OutboxFlushResponse);

        await flushOutboxBatch({
            pending,
            batch,
            controller,
            runRequest: (operation) => operation(new AbortController().signal),
            postMessages,
            assertCurrent: vi.fn(),
        });

        expect(postMessages).toHaveBeenCalledWith(batch, controller.signal);
        expect(pending).toEqual([]);
    });

    it('keeps messages appended during the request for a later batch', async () => {
        const pending = [message('first')];
        const batch = pending.slice();
        const postMessages = vi.fn(async () => {
            pending.push(message('later'));
            return { messages: [{ seq: 1, localId: 'first' }] } satisfies OutboxFlushResponse;
        });

        await flushOutboxBatch({
            pending,
            batch,
            controller: new AbortController(),
            runRequest: (operation) => operation(new AbortController().signal),
            postMessages,
            assertCurrent: vi.fn(),
        });

        expect(pending).toEqual([message('later')]);
    });

    it('propagates request failures without acknowledging pending messages', async () => {
        const pending = [message('first')];
        const error = new Error('offline');

        await expect(flushOutboxBatch({
            pending,
            batch: pending.slice(),
            controller: new AbortController(),
            runRequest: (operation) => operation(new AbortController().signal),
            postMessages: vi.fn().mockRejectedValue(error),
            assertCurrent: vi.fn(),
        })).rejects.toBe(error);

        expect(pending).toEqual([message('first')]);
    });

    it('aborts the send controller when the account request is aborted', async () => {
        const requestController = new AbortController();
        const sendController = new AbortController();
        const postMessages = vi.fn(async (_batch: OutboxMessage[], signal: AbortSignal) => {
            requestController.abort();
            expect(signal.aborted).toBe(true);
            return { messages: [{ seq: 1, localId: 'first' }] } satisfies OutboxFlushResponse;
        });

        const queued = [message('first')];
        await expect(flushOutboxBatch({
            pending: queued,
            batch: [message('first')],
            controller: sendController,
            runRequest: (operation) => operation(requestController.signal),
            postMessages,
            assertCurrent: vi.fn(),
        })).rejects.toMatchObject({ name: 'AbortError' });
        expect(queued).toHaveLength(1);
        expect(sendController.signal.aborted).toBe(true);
    });
});

it('never removes pending entries on a response missing a localId confirmation', async () => {
    const pending = [message('a'), message('b')];
    await expect(flushOutboxBatch({
        pending, batch: pending.slice(), controller: new AbortController(), assertCurrent: vi.fn(),
        runRequest: operation => operation(new AbortController().signal),
        postMessages: async () => ({ messages: [{ seq: 1, localId: 'a' }] }),
    })).rejects.toThrow('acknowledgement');
    expect(pending).toHaveLength(2);
});
