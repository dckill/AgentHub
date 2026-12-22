import { readFile } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';
import { PrismaPGlite } from 'pglite-prisma-adapter';
import { PrismaClient } from '@prisma/client';
import { beforeAll, afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
const holder = vi.hoisted(() => ({ client: null as any }));
vi.mock('./db', () => ({ db: new Proxy({}, { get: (_, key) => {
    const value = holder.client[key]; return typeof value === 'function' ? value.bind(holder.client) : value;
} }) }));
import { reserveAttachment, uploadLocalAttachment, completeRemoteAttachment, reconcileAttachmentInventory, enqueueSessionAttachmentCleanup } from './attachmentUploads';
import { runStorageCleanupBatch } from './storageCleanup';
import { inTx } from './inTx';
import { attachmentObjectStore } from './attachmentObjectStore';
let pg: PGlite;
const blobs = new Map<string, Buffer>();
const store = {
    list: vi.fn(async (prefix: string) => [...blobs].filter(([ref]) => ref.startsWith(`${prefix}/`)).map(([ref, bytes]) => ({ ref, size: bytes.length }))),
    put: vi.fn(async (ref: string, bytes: Buffer) => { blobs.set(ref, bytes); }),
    stat: vi.fn(async (ref: string) => { const value = blobs.get(ref); if (!value) throw new Error('missing'); return { size: value.length, etag: 'fixed' }; }),
    promote: vi.fn(async (source: string, target: string) => { blobs.set(target, blobs.get(source)!); }),
    remove: vi.fn(async (ref: string) => { blobs.delete(ref); }),
    removePrefix: vi.fn(async (prefix: string) => { for (const key of blobs.keys()) if (key.startsWith(`${prefix}/`)) blobs.delete(key); }),
};
beforeAll(async () => {
    pg = new PGlite();
    // This focused fixture mirrors every Session field read by attachment inventory:
    // id/accountId/createdAt. The real schema is checked by Prisma generation and migration tests.
    await pg.exec('CREATE TABLE "Session" ("id" TEXT PRIMARY KEY, "accountId" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);');
    await pg.exec(await readFile('prisma/migrations/20260905190000_attachment_upload_lifecycle/migration.sql', 'utf8'));
    await pg.exec(await readFile('prisma/migrations/20260905203000_attachment_inventory_snapshot_cursor/migration.sql', 'utf8'));
    holder.client = new PrismaClient({ adapter: new PrismaPGlite(pg) } as any);
}, 30_000);
afterAll(async () => { await holder.client?.$disconnect(); await pg?.close(); });
beforeEach(async () => {
    await pg.exec('TRUNCATE "AttachmentUpload", "AttachmentAccountInventory", "StorageCleanupTask", "Session"; INSERT INTO "Session" ("id", "accountId", "createdAt") VALUES (\'s1\', \'a1\', \'2000-01-01T00:00:00.000Z\');');
    blobs.clear(); vi.clearAllMocks();
    vi.spyOn(attachmentObjectStore, 'list').mockImplementation(store.list);
    process.env.AGENTHUB_QUOTA_ATTACHMENT_BYTES = '8';
    process.env.AGENTHUB_QUOTA_ATTACHMENT_COUNT = '2';
});
afterAll(() => { delete process.env.AGENTHUB_QUOTA_ATTACHMENT_BYTES; delete process.env.AGENTHUB_QUOTA_ATTACHMENT_COUNT; });
describe('durable attachment lifecycle on real PostgreSQL engine', () => {
    it('serializes competing reservations against cumulative quota', async () => {
        await reconcileAttachmentInventory('a1', store);
        const results = await Promise.allSettled([reserveAttachment('a1', 's1', 5, false), reserveAttachment('a1', 's1', 5, false)]);
        expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
        expect(await holder.client.attachmentUpload.count()).toBe(1);
    });
    it('accounts for historical bytes before accepting any new reservation', async () => {
        blobs.set('sessions/s1/attachments/old.enc', Buffer.alloc(7));
        await expect(reserveAttachment('a1', 's1', 2, false)).rejects.toMatchObject({ statusCode: 429 });
        expect((await holder.client.attachmentUpload.findUnique({ where: { ref: 'sessions/s1/attachments/old.enc' } })).declaredBytes).toBe(7);
    });
    it('rejects cross-ref capability and replay, commits exactly once', async () => {
        const a = await reserveAttachment('a1', 's1', 4, false);
        await expect(uploadLocalAttachment(a.record.ref + 'other', a.token, Buffer.alloc(4), store)).rejects.toMatchObject({ statusCode: 403 });
        await uploadLocalAttachment(a.record.ref, a.token, Buffer.alloc(4), store);
        await expect(uploadLocalAttachment(a.record.ref, a.token, Buffer.alloc(4), store)).rejects.toMatchObject({ statusCode: 403 });
        expect(store.put).toHaveBeenCalledTimes(1);
        expect((await holder.client.attachmentUpload.findUnique({ where: { id: a.record.id } })).status).toBe('committed');
    });
    it('holds quota on size mismatch until persistent cleanup succeeds', async () => {
        const a = await reserveAttachment('a1', 's1', 8, false);
        await expect(uploadLocalAttachment(a.record.ref, a.token, Buffer.alloc(9), store)).rejects.toMatchObject({ statusCode: 413 });
        expect(store.put).not.toHaveBeenCalled();
        await expect(reserveAttachment('a1', 's1', 1, false)).rejects.toMatchObject({ statusCode: 429 });
        await holder.client.storageCleanupTask.updateMany({ data: { availableAt: new Date(0) } });
        await runStorageCleanupBatch(store);
        expect(await holder.client.attachmentUpload.count()).toBe(0);
    });
    it('recovers object-success / commit-failure after a worker restart', async () => {
        const a = await reserveAttachment('a1', 's1', 4, false);
        store.put.mockImplementationOnce(async (ref, bytes) => {
            blobs.set(ref, bytes);
            await pg.exec('DELETE FROM "Session";');
        });
        await expect(uploadLocalAttachment(a.record.ref, a.token, Buffer.alloc(4), store)).rejects.toMatchObject({ statusCode: 409 });
        expect(blobs.has(a.record.ref)).toBe(true);
        await holder.client.storageCleanupTask.updateMany({ data: { availableAt: new Date(0), leaseUntil: new Date(0), leaseToken: 'dead-process' } });
        await runStorageCleanupBatch(store);
        expect(blobs.has(a.record.ref)).toBe(false);
        expect(await holder.client.storageCleanupTask.count()).toBe(0);
    });
    it('deletes session transactionally and retries failed object deletion without releasing quota', async () => {
        const a = await reserveAttachment('a1', 's1', 4, false);
        await uploadLocalAttachment(a.record.ref, a.token, Buffer.alloc(4), store);
        await inTx(async tx => { await enqueueSessionAttachmentCleanup(tx, 's1'); await tx.session.delete({ where: { id: 's1' }, select: { id: true } }); });
        await holder.client.storageCleanupTask.updateMany({ data: { availableAt: new Date(0) } });
        store.remove.mockRejectedValueOnce(new Error('S3 unavailable'));
        store.removePrefix.mockRejectedValueOnce(new Error('S3 unavailable'));
        await runStorageCleanupBatch(store);
        expect(await holder.client.attachmentUpload.count()).toBe(1);
        expect(await holder.client.storageCleanupTask.count()).toBe(2);
        await holder.client.storageCleanupTask.updateMany({ data: { availableAt: new Date(0) } });
        await runStorageCleanupBatch(store);
        expect(blobs.size).toBe(0);
        expect(await holder.client.attachmentUpload.count()).toBe(0);
    });
    it('finishes multiple inventory pages on the first upload without skipping quota checks', async () => {
        for (let i = 0; i < 27; i++) await pg.query('INSERT INTO "Session" VALUES ($1, $2)', [`history-${i}`, 'a1']);
        const upload = await reserveAttachment('a1', 's1', 2, false);
        expect(upload.record.id).toBeTruthy();
        expect((await holder.client.attachmentAccountInventory.findUnique({ where: { accountId: 'a1' } })).reconciledAt).toBeInstanceOf(Date);
    });
    it('advances a bounded historical cursor and returns retryable status until complete', async () => {
        for (let i = 0; i < 27; i++) await pg.query('INSERT INTO "Session" VALUES ($1, $2)', [`history-${String(i).padStart(2, '0')}`, 'a1']);
        blobs.set('sessions/s1/attachments/last.enc', Buffer.alloc(7));
        await expect(reconcileAttachmentInventory('a1', store)).rejects.toMatchObject({ statusCode: 503 });
        expect((await holder.client.attachmentAccountInventory.findUnique({ where: { accountId: 'a1' } })).reconciledAt).toBeNull();
        await expect(reserveAttachment('a1', 's1', 2, false)).rejects.toMatchObject({ statusCode: 429 });
        expect((await holder.client.attachmentAccountInventory.findUnique({ where: { accountId: 'a1' } })).reconciledAt).toBeInstanceOf(Date);
    });
    it('uses a created-at/id high-water snapshot so a concurrent low-id session is not skipped', async () => {
        await pg.query('INSERT INTO "Session" ("id", "accountId", "createdAt") VALUES ($1, $2, $3)', ['z-first', 'a1', '2020-01-01T00:00:00.000Z']);
        for (let i = 0; i < 25; i++) await pg.query('INSERT INTO "Session" ("id", "accountId", "createdAt") VALUES ($1, $2, $3)', [`middle-${i}`, 'a1', '2020-01-01T00:00:00.000Z']);
        blobs.set('sessions/z-first/attachments/old.enc', Buffer.alloc(3));
        await expect(reconcileAttachmentInventory('a1', store)).rejects.toMatchObject({ statusCode: 503 });
        // Low lexical IDs created after this fixed snapshot wait for a later reconciliation.
        await pg.query('INSERT INTO "Session" ("id", "accountId", "createdAt") VALUES ($1, $2, $3)', ['a-late-low-id', 'a1', '2021-01-01T00:00:00.000Z']);
        blobs.set('sessions/a-late-low-id/attachments/late.enc', Buffer.alloc(5));
        await reconcileAttachmentInventory('a1', store);
        expect(await holder.client.attachmentUpload.findUnique({ where: { ref: 'sessions/z-first/attachments/old.enc' } })).toBeTruthy();
        expect(await holder.client.attachmentUpload.findUnique({ where: { ref: 'sessions/a-late-low-id/attachments/late.enc' } })).toBeNull();
    });
    it('rejects expired uploads before object write', async () => {
        const a = await reserveAttachment('a1', 's1', 4, false);
        await holder.client.attachmentUpload.update({ where: { id: a.record.id }, data: { expiresAt: new Date(0) } });
        await expect(uploadLocalAttachment(a.record.ref, a.token, Buffer.alloc(4), store)).rejects.toMatchObject({ statusCode: 403 });
        expect(store.put).not.toHaveBeenCalled();
    });
    it('rejects final-size mismatch without making the attachment ready', async () => {
        const a = await reserveAttachment('a1', 's1', 4, true);
        blobs.set(a.record.stagingRef!, Buffer.alloc(4));
        store.promote.mockImplementationOnce(async (_, ref) => { blobs.set(ref, Buffer.alloc(6)); });
        await expect(completeRemoteAttachment(a.record.ref, 'a1', store)).rejects.toMatchObject({ statusCode: 413 });
        expect((await holder.client.attachmentUpload.findUnique({ where: { id: a.record.id } })).status).toBe('uploading');
    });
    it('keeps the task and quota when an external delete never finishes', async () => {
        const a = await reserveAttachment('a1', 's1', 4, false);
        await holder.client.storageCleanupTask.updateMany({ data: { availableAt: new Date(0) } });
        let entered!: () => void;
        const started = new Promise<void>(resolve => { entered = resolve; });
        store.remove.mockImplementationOnce(async () => { entered(); await new Promise(() => {}); });
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
        try {
            const run = runStorageCleanupBatch(store);
            await started;
            await vi.advanceTimersByTimeAsync(30_001);
            await run;
        } finally { vi.useRealTimers(); }
        expect(await holder.client.attachmentUpload.count()).toBe(1);
        const task = await holder.client.storageCleanupTask.findUnique({ where: { id: `upload:${a.record.id}` } });
        expect(task.leaseToken).toBeTruthy();
        expect(task.leaseUntil!.getTime()).toBeGreaterThan(Date.now());
        await runStorageCleanupBatch(store);
        expect(store.remove).toHaveBeenCalledTimes(1);
    });
    it('does not acknowledge a task after losing its lease', async () => {
        const a = await reserveAttachment('a1', 's1', 4, false);
        await holder.client.storageCleanupTask.updateMany({ data: { availableAt: new Date(0) } });
        store.remove.mockImplementationOnce(async () => {
            await holder.client.storageCleanupTask.update({ where: { id: `upload:${a.record.id}` }, data: { leaseToken: 'new-worker' } });
        });
        await runStorageCleanupBatch(store);
        expect(await holder.client.attachmentUpload.count()).toBe(1);
        expect(await holder.client.storageCleanupTask.count()).toBe(1);
    });
    it('S3 replay can change staging but cannot change committed final bytes', async () => {
        const a = await reserveAttachment('a1', 's1', 4, true);
        blobs.set(a.record.stagingRef!, Buffer.from('good'));
        await completeRemoteAttachment(a.record.ref, 'a1', store);
        blobs.set(a.record.stagingRef!, Buffer.from('evil'));
        await completeRemoteAttachment(a.record.ref, 'a1', store);
        expect(blobs.get(a.record.ref)?.toString()).toBe('good');
        expect(store.promote).toHaveBeenCalledTimes(1);
    });
    it('rejects a stale committed completion after its session was deleted', async () => {
        const a = await reserveAttachment('a1', 's1', 4, true);
        blobs.set(a.record.stagingRef!, Buffer.alloc(4));
        await completeRemoteAttachment(a.record.ref, 'a1', store);
        await pg.exec('DELETE FROM "Session" WHERE "id" = \'s1\';');
        await expect(completeRemoteAttachment(a.record.ref, 'a1', store)).rejects.toMatchObject({ statusCode: 404 });
        expect(store.promote).toHaveBeenCalledTimes(1);
    });
});
