import type { OutboxMessage } from './outboxService';

export type { OutboxMessage };

export type OutboxFlushResponse = {
    messages: Array<{ seq: number; localId?: string | null }>;
};

export type OutboxFlushParams = {
    pending: OutboxMessage[];
    batch: OutboxMessage[];
    controller: AbortController;
    runRequest: (operation: (signal: AbortSignal) => Promise<OutboxFlushResponse>) => Promise<OutboxFlushResponse>;
    postMessages: (batch: OutboxMessage[], signal: AbortSignal) => Promise<OutboxFlushResponse>;
    assertCurrent: () => void;
};

/** Flush one immutable outbox batch without advancing the independent receive cursor. */
export async function flushOutboxBatch(params: OutboxFlushParams): Promise<void> {
    const abortSend = () => params.controller.abort();
    const response = await params.runRequest(async (requestSignal) => {
        requestSignal.addEventListener('abort', abortSend, { once: true });
        try {
            return await params.postMessages(params.batch, params.controller.signal);
        } finally {
            requestSignal.removeEventListener('abort', abortSend);
        }
    });

    params.assertCurrent();
    if (params.controller.signal.aborted) throw new DOMException('Send cancelled', 'AbortError');
    const confirmed = new Set(response.messages.map(message => message.localId));
    if (params.batch.some(message => !confirmed.has(message.localId))) {
        throw new Error('Incomplete message acknowledgement');
    }
    params.pending.splice(0, params.batch.length);
}
