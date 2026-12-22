import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ events: [] as any[] }));
const emitUpdate = vi.hoisted(() => vi.fn());
const db = vi.hoisted(() => ({
    outboxEvent: {
        create: vi.fn(async ({ data }: any) => { state.events.push({ ...data, attempts: 0, deliveredAt: null, leaseUntil: null, leaseToken: null }); }),
        findMany: vi.fn(async () => state.events.filter(event => !event.deliveredAt && !event.leaseUntil)),
        updateMany: vi.fn(async ({ where, data }: any) => {
            const event = state.events.find(candidate => candidate.id === where.id && (!where.leaseToken || candidate.leaseToken === where.leaseToken));
            if (!event) return { count: 0 };
            if (where.deliveredAt === null && event.deliveredAt) return { count: 0 };
            const increment = data.attempts?.increment;
            const previousAttempts = event.attempts;
            Object.assign(event, data);
            if (increment) event.attempts = previousAttempts + increment;
            return { count: 1 };
        }),
    },
}));

vi.mock('@/storage/db', () => ({ db }));
vi.mock('@/app/events/eventRouter', () => ({ eventRouter: { emitUpdate } }));
vi.mock('@/utils/randomKeyNaked', () => ({ randomKeyNaked: () => Math.random().toString(36).slice(2) }));
vi.mock('@/utils/log', () => ({ log: vi.fn() }));

import { enqueueUpdate, runOutboxBatch } from './outbox';

describe('persistent outbox', () => {
    beforeEach(() => { state.events.length = 0; vi.clearAllMocks(); });

    it('delivers a committed update then records completion', async () => {
        await enqueueUpdate(db as any, { userId: 'u1', payload: { type: 'kv-batch-update', changes: [] } as any, recipientFilter: { type: 'user-scoped-only' } });
        await runOutboxBatch();
        expect(emitUpdate).toHaveBeenCalledTimes(1);
        expect(state.events[0]).toMatchObject({ deliveredAt: expect.any(Date), leaseToken: null, leaseUntil: null });
    });

    it('retains a failed delivery for a later retry', async () => {
        emitUpdate.mockImplementationOnce(() => { throw new Error('socket unavailable'); });
        await enqueueUpdate(db as any, { userId: 'u1', payload: { type: 'kv-batch-update', changes: [] } as any, recipientFilter: { type: 'user-scoped-only' } });
        await runOutboxBatch();
        expect(state.events[0]).toMatchObject({ deliveredAt: null, leaseToken: null, leaseUntil: null, attempts: 1, lastError: expect.stringContaining('socket unavailable') });
        expect(state.events[0].availableAt).toBeInstanceOf(Date);
    });
});
