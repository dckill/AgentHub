import fastify from 'fastify';
import { serializerCompiler, validatorCompiler, ZodTypeProvider } from 'fastify-type-provider-zod';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Fastify } from '../types';

const { db, emitUpdate, allocateUserSeq, allocateUserSeqBatch } = vi.hoisted(() => {
    const db: any = {
        machine: {
            findFirst: vi.fn(),
            count: vi.fn(),
            create: vi.fn(),
        },
        $transaction: vi.fn(),
    };
    return {
        db,
        emitUpdate: vi.fn(),
        allocateUserSeq: vi.fn(async () => 1),
        allocateUserSeqBatch: vi.fn(async () => [1, 2]),
    };
});

vi.mock('@/storage/db', () => ({ db }));
vi.mock('@/storage/seq', () => ({ allocateUserSeq, allocateUserSeqBatch }));
vi.mock('@/utils/log', () => ({ log: vi.fn() }));
vi.mock('@/utils/randomKeyNaked', () => ({ randomKeyNaked: vi.fn(() => 'update-id') }));
vi.mock('@/app/events/eventRouter', () => ({
    eventRouter: { emitUpdate },
    buildNewMachineUpdate: vi.fn(() => ({})),
    buildUpdateMachineUpdate: vi.fn(() => ({})),
    buildDeleteMachineUpdate: vi.fn(() => ({})),
}));

import { machinesRoutes } from './machinesRoutes';

async function createApp() {
    const app = fastify();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    const typed = app.withTypeProvider<ZodTypeProvider>() as unknown as Fastify;
    typed.decorate('authenticate', async (request: any) => { request.userId = 'user-1'; });
    machinesRoutes(typed);
    await typed.ready();
    return typed;
}

describe('machinesRoutes account quota', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        db.machine.findFirst.mockResolvedValue(null);
        db.machine.count.mockResolvedValue(1_000);
        db.machine.create.mockResolvedValue({
            id: 'machine-1', metadata: 'metadata', metadataVersion: 1,
            daemonState: null, daemonStateVersion: 0, dataEncryptionKey: null,
            active: false, lastActiveAt: new Date(1), createdAt: new Date(1), updatedAt: new Date(1),
        });
        db.$transaction.mockImplementation(async (callback: any) => callback(db));
    });

    it.each([true, false])('resolves a concurrent registration only in the same account (%s)', async sameAccount => {
        const { Prisma } = await import('@prisma/client');
        db.machine.count.mockResolvedValue(0);
        db.machine.create.mockRejectedValueOnce(new Prisma.PrismaClientKnownRequestError('conflict', {
            code: 'P2002', clientVersion: 'test',
        }));
        db.machine.findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce(sameAccount ? {
            id: 'machine-1', metadata: 'winner', createdAt: new Date(1), updatedAt: new Date(2), lastActiveAt: new Date(2),
        } : null);
        const app = await createApp();
        const response = await app.inject({
            method: 'POST', url: '/v1/machines', payload: { id: 'machine-1', metadata: 'loser' },
        });
        expect(response.statusCode).toBe(sameAccount ? 200 : 409);
        expect(response.json().machine?.metadata).toBe(sameAccount ? 'winner' : undefined);
        expect(db.machine.findFirst).toHaveBeenLastCalledWith({ where: { id: 'machine-1', accountId: 'user-1' } });
        expect(emitUpdate).not.toHaveBeenCalled();
        await app.close();
    });

    it('returns 429 before sequence allocation and creation when the machine quota is full', async () => {
        const app = await createApp();
        const response = await app.inject({
            method: 'POST',
            url: '/v1/machines',
            payload: { id: 'machine-1', metadata: 'metadata' },
        });

        expect(response.statusCode).toBe(429);
        expect(response.json()).toEqual({ error: 'quota-exceeded', resource: 'machines', limit: 1_000 });
        expect(db.machine.create).not.toHaveBeenCalled();
        expect(allocateUserSeq).not.toHaveBeenCalled();
        expect(emitUpdate).not.toHaveBeenCalled();
        await app.close();
    });
});

it('only confirms a recent full registration once, scoped to account and current revisions', async () => {
    const machine = {
        id: 'm', metadata: 'old', daemonState: 'current', metadataVersion: 10, daemonStateVersion: 140,
        active: true, createdAt: new Date(1), updatedAt: new Date(2), lastActiveAt: new Date(2),
    };
    db.machine.findFirst.mockResolvedValue(machine);
    db.machine.updateMany = vi.fn().mockResolvedValueOnce({ count: 0 }).mockResolvedValueOnce({ count: 1 });
    db.machine.findFirstOrThrow = vi.fn().mockResolvedValue(machine);
    db.outboxEvent = { create: vi.fn() };
    db.$transaction.mockImplementation(async (callback: any) => callback(db));
    const app = await createApp();
    const url = '/v1/machines/m/recovery';
    const register = (daemonState?: string) => app.inject({
        method: 'POST', url: '/v1/machines', payload: { id: 'm', metadata: 'fresh', dataEncryptionKey: 'AQ==', daemonState },
    });
    try {
        await register();
        expect((await app.inject({ url })).json().preview).toBeNull();
        await register('state');
        const { preview } = (await app.inject({ url })).json();
        expect(preview.registrationMetadata).toBe('fresh');
        expect(db.machine.updateMany).not.toHaveBeenCalled();
        const commit = () => app.inject({ method:'POST', url, payload:{
            registrationId: preview.registrationId, metadataVersion: 10, daemonStateVersion: 140, keepMetadata: false,
        } });
        expect((await commit()).statusCode).toBe(409);
        expect(db.outboxEvent.create).not.toHaveBeenCalled();
        expect((await commit()).statusCode).toBe(200);
        expect(db.machine.updateMany).toHaveBeenCalledWith(expect.objectContaining({
            where: { id:'m', accountId:'user-1', createdAt:new Date(1), active:true, metadataVersion:10, daemonStateVersion:140 },
            data: expect.objectContaining({metadata:'fresh', dataEncryptionKey:new Uint8Array([1])}),
        }));
        expect(db.outboxEvent.create).toHaveBeenCalledTimes(2);
        expect((await commit()).statusCode).toBe(409);
    } finally {
        await app.close();
    }
});
