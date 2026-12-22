import { beforeEach, describe, expect, it, vi } from 'vitest';
import fastify from 'fastify';
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from 'fastify-type-provider-zod';
import type { Fastify } from '../types';

const { accountFindUnique, accountSyncEventFindFirst, accountSyncEventFindMany } = vi.hoisted(() => ({
    accountFindUnique: vi.fn(),
    accountSyncEventFindFirst: vi.fn(),
    accountSyncEventFindMany: vi.fn(),
}));

vi.mock('@/storage/db', () => ({
    db: {
        account: {
            findUnique: accountFindUnique,
        },
        accountSyncEvent: {
            findFirst: accountSyncEventFindFirst,
            findMany: accountSyncEventFindMany,
        },
    },
}));

import { v4SyncRoutes } from './v4SyncRoutes';

async function createApp() {
    const app = fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    const typed = app.withTypeProvider<ZodTypeProvider>() as unknown as Fastify;

    typed.decorate('authenticate', async (request: any, reply: any) => {
        const userId = request.headers['x-user-id'];
        if (typeof userId !== 'string') {
            return reply.code(401).send({ error: 'Unauthorized' });
        }
        request.userId = userId;
    });

    v4SyncRoutes(typed);
    await typed.ready();
    return typed;
}

describe('v4SyncRoutes', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        accountSyncEventFindFirst.mockResolvedValue({ seq: 1 });
    });

    it('rejects unauthenticated sync requests', async () => {
        const app = await createApp();

        const response = await app.inject({
            method: 'GET',
            url: '/v4/sync?after_seq=0',
        });

        expect(response.statusCode).toBe(401);
        expect(accountFindUnique).not.toHaveBeenCalled();
        expect(accountSyncEventFindMany).not.toHaveBeenCalled();
        await app.close();
    });

    it.each(['-1', '1.5', 'not-a-number'])('rejects invalid after_seq=%s', async (afterSeq) => {
        const app = await createApp();

        const response = await app.inject({
            method: 'GET',
            url: `/v4/sync?after_seq=${afterSeq}`,
            headers: { 'x-user-id': 'user-1' },
        });

        expect(response.statusCode).toBe(400);
        expect(accountFindUnique).not.toHaveBeenCalled();
        expect(accountSyncEventFindMany).not.toHaveBeenCalled();
        await app.close();
    });

    it('returns current cursor and no snapshot requirement when cursor is current', async () => {
        accountFindUnique.mockResolvedValueOnce({ seq: 12 });
        accountSyncEventFindMany.mockResolvedValueOnce([]);
        const app = await createApp();

        const response = await app.inject({
            method: 'GET',
            url: '/v4/sync?after_seq=12',
            headers: { 'x-user-id': 'user-1' },
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ cursor: 12, retentionFloor: 0, events: [], requiresSnapshot: false, hasMore: false, nextCursor: null });
        await app.close();
    });

    it('returns durable events when the cursor range is contiguous', async () => {
        accountFindUnique.mockResolvedValueOnce({ seq: 11 });
        accountSyncEventFindMany.mockResolvedValueOnce([
            { seq: 11, type: 'message-created', payload: { sessionId: 's1', messageId: 'm1', sessionSeq: 3 } },
        ]);
        const app = await createApp();

        const response = await app.inject({
            method: 'GET',
            url: '/v4/sync?after_seq=10',
            headers: { 'x-user-id': 'user-1' },
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({
            cursor: 11,
            retentionFloor: 0,
            events: [{ type: 'message-created', seq: 11, sessionId: 's1', messageId: 'm1', sessionSeq: 3 }],
            requiresSnapshot: false,
            hasMore: false,
            nextCursor: null,
        });
        await app.close();
    });

    it('asks clients to fall back to snapshot when the durable log has gaps', async () => {
        accountFindUnique.mockResolvedValueOnce({ seq: 20 });
        accountSyncEventFindMany.mockResolvedValueOnce([]);
        const app = await createApp();

        const response = await app.inject({
            method: 'GET',
            url: '/v4/sync?after_seq=10',
            headers: { 'x-user-id': 'user-1' },
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ cursor: 20, retentionFloor: 0, events: [], requiresSnapshot: true, hasMore: false, nextCursor: null });
        await app.close();
    });

    it('asks clients to fall back to snapshot when returned events are not contiguous', async () => {
        accountFindUnique.mockResolvedValueOnce({ seq: 12 });
        accountSyncEventFindMany.mockResolvedValueOnce([
            { seq: 12, type: 'message-created', payload: { sessionId: 's1', messageId: 'm1', sessionSeq: 3 } },
        ]);
        const app = await createApp();

        const response = await app.inject({
            method: 'GET',
            url: '/v4/sync?after_seq=10',
            headers: { 'x-user-id': 'user-1' },
        });

        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({
            cursor: 12,
            retentionFloor: 0,
            events: [],
            requiresSnapshot: true,
            hasMore: false,
            nextCursor: null,
        });
        await app.close();
    });

    it('does not return partial events when the backlog is larger than one sync page', async () => {
        accountFindUnique.mockResolvedValueOnce({ seq: 600 });
        accountSyncEventFindMany.mockResolvedValueOnce(
            Array.from({ length: 501 }, (_, index) => ({
                seq: index + 1,
                type: 'message-created',
                payload: { sessionId: 's1', messageId: `m${index + 1}`, sessionSeq: index + 1 },
            })),
        );
        const app = await createApp();

        const response = await app.inject({
            method: 'GET',
            url: '/v4/sync?after_seq=0',
            headers: { 'x-user-id': 'user-1' },
        });

        expect(response.statusCode).toBe(200);
        const body = response.json();
        expect(body).toMatchObject({
            cursor: 600,
            retentionFloor: 0,
            requiresSnapshot: false,
            hasMore: true,
            nextCursor: 500,
        });
        expect(body.events).toHaveLength(500);
        expect(body.events[0]).toMatchObject({ type: 'message-created', seq: 1 });
        expect(body.events.at(-1)).toMatchObject({ type: 'message-created', seq: 500 });
        await app.close();
    });

    it('requires a snapshot when the requested cursor predates retained events', async () => {
        accountFindUnique.mockResolvedValueOnce({ seq: 10 });
        accountSyncEventFindFirst.mockResolvedValueOnce({ seq: 7 });
        accountSyncEventFindMany.mockResolvedValueOnce([
            { seq: 7, type: 'message-created', payload: { sessionId: 's1', messageId: 'm7', sessionSeq: 7 } },
        ]);
        const app = await createApp();
        const response = await app.inject({ method: 'GET', url: '/v4/sync?after_seq=5', headers: { 'x-user-id': 'user-1' } });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ cursor: 10, retentionFloor: 6, events: [], requiresSnapshot: true, hasMore: false, nextCursor: null });
        await app.close();
    });
});
