import { PGlite } from '@electric-sql/pglite';
import { PrismaClient, Prisma } from '@prisma/client';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const injected = vi.hoisted(() => ({
    client: undefined as PrismaClient | undefined,
    update: undefined as ((args: Prisma.SessionUpdateManyArgs) => Promise<Prisma.BatchPayload>) | undefined,
}));
// Replace only the production client binding. All model operations below run
// against the actual in-memory PostgreSQL engine through Prisma's adapter.
vi.mock('@/storage/db', () => ({ db: { session: {
    findFirst: (args: Prisma.SessionFindFirstArgs) => injected.client!.session.findFirst(args),
    findMany: (args: Prisma.SessionFindManyArgs) => injected.client!.session.findMany(args),
    updateMany: (args: Prisma.SessionUpdateManyArgs) => injected.update ? injected.update(args) : injected.client!.session.updateMany(args),
} } }));
import { claimSessionControl, getSessionControl, releaseSessionControl, releaseDisconnectedDeviceControl } from './sessionControl';

const migrations = resolve(__dirname, '../../../prisma/migrations');
let pg: PGlite;
let client: PrismaClient;
function gate() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
}

describe('session control PostgreSQL-backed CAS', () => {
    beforeAll(async () => {
        pg = new PGlite();
        const entries = readdirSync(migrations).filter(name => statSync(resolve(migrations, name)).isDirectory()).sort();
        for (const entry of entries) {
            if (entry === '20260905013000_session_control_epoch') {
                await pg.exec(`
                    INSERT INTO "Account" ("id", "publicKey", "updatedAt") VALUES ('legacy-account', 'legacy-key', now());
                    INSERT INTO "Session" ("id", "tag", "accountId", "metadata", "updatedAt") VALUES ('legacy-session', 'legacy-tag', 'legacy-account', 'encrypted', now());
                `);
            }
            await pg.exec(readFileSync(resolve(migrations, entry, 'migration.sql'), 'utf8'));
        }
        client = new PrismaClient({ adapter: new PrismaPGlite(pg) as any });
        injected.client = client;
        injected.update = undefined;
        await client.account.create({ data: { id: 'epoch-account', publicKey: 'epoch-public-key' } });
        await client.$disconnect();
    }, 60_000);
    afterAll(async () => { await pg?.close(); });
    afterEach(async () => { vi.restoreAllMocks(); await client?.$disconnect(); });
    beforeEach(async () => {
        client = new PrismaClient({ adapter: new PrismaPGlite(pg) as any });
        injected.client = client;
        injected.update = undefined;
        await client.session.deleteMany({ where: { accountId: 'epoch-account' } });
        await client.session.create({ data: { id: 'epoch-session', tag: 'epoch-tag', accountId: 'epoch-account', metadata: 'encrypted' } });
    });

    it('applies the migration default and grants exactly one competing device', async () => {
        expect((await getSessionControl('legacy-account', 'legacy-session')).controlEpoch).toBe(0);
        expect((await getSessionControl('epoch-account', 'epoch-session')).controlEpoch).toBe(0);
        const responses = await Promise.all([
            claimSessionControl('epoch-account', 'epoch-session', 'a', 10),
            claimSessionControl('epoch-account', 'epoch-session', 'b', 20),
        ]);
        expect(responses.map(r => r.result).sort()).toEqual(['granted', 'occupied']);
        const state = await getSessionControl('epoch-account', 'epoch-session');
        expect(state.controlEpoch).toBe(1);
        expect(state.activeDeviceId).toBe(responses.find(r => r.result === 'granted')?.activeDeviceId);
    });

    it('keeps concurrent repeated claims by the current owner idempotent', async () => {
        await claimSessionControl('epoch-account', 'epoch-session', 'a', 10);
        const responses = await Promise.all([20, 30, 40].map(now => claimSessionControl('epoch-account', 'epoch-session', 'a', now)));
        expect(responses).toEqual(Array.from({ length: 3 }, () => ({ result: 'granted', sessionId: 'epoch-session', activeDeviceId: 'a', activeDeviceAt: 10, controlEpoch: 1 })));
        expect((await getSessionControl('epoch-account', 'epoch-session')).controlEpoch).toBe(1);
    });

    it.each(['release', 'disconnect'] as const)('rejects an old %s CAS after release and same-owner reclaim', async kind => {
        await claimSessionControl('epoch-account', 'epoch-session', 'a', 10);
        const entered = gate();
        const resume = gate();
        const updateMany = client.session.updateMany.bind(client.session);
        injected.update = async args => {
            injected.update = undefined;
            entered.resolve();
            await resume.promise;
            return updateMany(args);
        };
        const pending = kind === 'release'
            ? releaseSessionControl('epoch-account', 'epoch-session', 'a', 20)
            : releaseDisconnectedDeviceControl({ accountId: 'epoch-account', deviceId: 'a', now: 20, io: { in: () => ({ fetchSockets: async () => [] }) } as any });
        await entered.promise;
        // Actual competing writes represent release then reclaim (owner ABA).
        await updateMany({ where: { id: 'epoch-session', controlEpoch: 1 }, data: { activeDeviceId: null, controlEpoch: { increment: 1 } } });
        await updateMany({ where: { id: 'epoch-session', controlEpoch: 2 }, data: { activeDeviceId: 'a', activeDeviceAt: new Date(30), controlEpoch: { increment: 1 } } });
        resume.resolve();
        const response = await pending;
        if (kind === 'disconnect') expect(response).toEqual([]);
        else expect(response).toMatchObject({ result: 'occupied', activeDeviceId: 'a', controlEpoch: 3 });
        expect(await getSessionControl('epoch-account', 'epoch-session')).toMatchObject({ activeDeviceId: 'a', controlEpoch: 3, activeDeviceAt: 30 });
    });

    it('does not capture a reconnected owner epoch after the socket snapshot begins', async () => {
        await claimSessionControl('epoch-account', 'epoch-session', 'a', 10);
        const io = { in: () => ({ fetchSockets: async () => {
            // A socket snapshot can be stale by the time it arrives. A new
            // owner generation must not become eligible for this cleanup.
            await client.session.updateMany({ where: { id: 'epoch-session', controlEpoch: 1 }, data: { activeDeviceId: null, controlEpoch: { increment: 1 } } });
            await client.session.updateMany({ where: { id: 'epoch-session', controlEpoch: 2 }, data: { activeDeviceId: 'a', activeDeviceAt: new Date(30), controlEpoch: { increment: 1 } } });
            return [];
        } }) };
        expect(await releaseDisconnectedDeviceControl({ accountId: 'epoch-account', deviceId: 'a', now: 40, io: io as any })).toEqual([]);
        expect(await getSessionControl('epoch-account', 'epoch-session')).toMatchObject({ activeDeviceId: 'a', controlEpoch: 3, activeDeviceAt: 30 });
    });

    it('returns the epoch of its successful update even if a later transfer commits before the response', async () => {
        const updateMany = client.session.updateMany.bind(client.session);
        injected.update = async args => {
            injected.update = undefined;
            const applied = await updateMany(args);
            await updateMany({ where: { id: 'epoch-session', controlEpoch: 1 }, data: { activeDeviceId: null, controlEpoch: { increment: 1 } } });
            await updateMany({ where: { id: 'epoch-session', controlEpoch: 2 }, data: { activeDeviceId: 'b', controlEpoch: { increment: 1 } } });
            return applied;
        };
        expect(await claimSessionControl('epoch-account', 'epoch-session', 'a', 10)).toMatchObject({ result: 'granted', activeDeviceId: 'a', controlEpoch: 1 });
        expect(await getSessionControl('epoch-account', 'epoch-session')).toMatchObject({ activeDeviceId: 'b', controlEpoch: 3 });
    });
});
