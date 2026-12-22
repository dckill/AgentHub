import { PGlite } from '@electric-sql/pglite';
import { PrismaClient } from '@prisma/client';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, it, vi } from 'vitest';
import { sessionDelete } from './sessionDelete';

const deps = vi.hoisted(() => ({ db: {} as any, broadcast: vi.fn() }));
vi.mock('@/storage/db', () => ({ db: deps.db }));
vi.mock('@/app/events/eventRouter', () => ({ buildDeleteSessionUpdate: vi.fn() }));
vi.mock('@/app/events/outbox', () => ({ enqueueUpdate: deps.broadcast }));
vi.mock('@/storage/seq', () => ({ allocateUserSeq: vi.fn() }));
vi.mock('@/storage/attachmentUploads', () => ({}));
vi.mock('@/utils/log', () => ({ log: vi.fn() }));

it('prunes only unchanged, inactive empty rows and publishes only the successful removal', async () => {
    const pg = new PGlite();
    const client = new PrismaClient({ adapter: new PrismaPGlite(pg) as any });
    deps.db.$transaction = client.$transaction.bind(client);
    try {
        const root = resolve(__dirname, '../../../prisma/migrations');
        for (const entry of readdirSync(root, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort()) {
            await pg.exec(readFileSync(resolve(root, entry, 'migration.sql'), 'utf8'));
        }
        await client.account.create({ data: { id: 'owner', publicKey: 'test' } });
        const old = new Date(Date.now() - 172800000);
        const expected = { metadataVersion: 0, agentStateVersion: 0, runnerEpoch: 0 };
        const prune = (id: string, uid = 'owner') => sessionDelete({ uid }, id, expected);
        for (const [id, changes] of Object.entries({
            live: { active: true }, fresh: { updatedAt: new Date() }, changed: { metadataVersion: 1 },
            resumed: { runnerEpoch: 2 }, busy: { thinking: true }, sent: { seq: 1 }, linked: {}, empty: {},
        })) {
            await client.session.create({ data: { id, tag: id, accountId: 'owner', metadata: 'encrypted',
                active: false, updatedAt: old, lastActiveAt: old, ...changes } });
            if (id === 'linked') await client.sessionMessage.create({ data: { sessionId: id, seq: 1, content: { t: 'encrypted', c: 'fixture' } } });
            if (id !== 'empty') expect(await prune(id)).toBe(false);
        }
        expect(await prune('empty', 'another')).toBe(false);
        expect(await prune('empty')).toBe(true);
        expect(await prune('empty')).toBe(false);
        expect(deps.broadcast).toHaveBeenCalledTimes(1);
        expect(await client.session.count()).toBe(7);
    } finally {
        await client.$disconnect();
        await pg.close();
    }
}, 60000);
