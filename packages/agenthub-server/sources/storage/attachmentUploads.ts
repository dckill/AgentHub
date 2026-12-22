import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { db } from './db';
import { inTx, type Tx } from './inTx';
import { attachmentObjectStore, type AttachmentObjectStore } from './attachmentObjectStore';

export const UPLOAD_TTL_MS = 15 * 60_000;
export const UPLOAD_SETTLE_MS = 15 * 60_000;
const MAX_INVENTORY_OBJECTS = 10_000;
export class AttachmentUploadError extends Error {
    constructor(public statusCode: number, message: string) { super(message); }
}
function quota(name: string, fallback: number): number {
    const value = Number(process.env[name]);
    return Number.isSafeInteger(value) && value > 0 && value <= Number.MAX_SAFE_INTEGER / 2 ? value : fallback;
}
export function attachmentBudgetAllows(ready: boolean, used: number, count: number, bytes: number, maxBytes: number, maxCount: number) {
    return ready && Number.isSafeInteger(used) && Number.isSafeInteger(bytes) && bytes >= 0 && used >= 0 && used <= maxBytes - bytes && count < maxCount;
}
export function validateUploadCapability(record: { nonceHash: string; purpose: string; status: string; expiresAt: Date }, nonceHash: string, now: number) {
    const expected = Buffer.from(record.nonceHash);
    const received = Buffer.from(nonceHash);
    return record.purpose === 'attachment-upload' && record.status === 'reserved' && record.expiresAt.getTime() > now
        && expected.length === received.length && timingSafeEqual(expected, received);
}
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

/** Enumerate historical objects before the first reservation. Bounded failures stay fail-closed.
 * Run again by removing the inventory marker during maintenance if storage is restored externally. */
export async function reconcileAttachmentInventory(accountId: string, store: AttachmentObjectStore = attachmentObjectStore) {
    const inventory = await db.attachmentAccountInventory.findUnique({ where: { accountId } });
    if (inventory?.reconciledAt) return;
    const cursor = inventory?.sessionCursor ?? null;
    const cursorCreatedAt = inventory?.sessionCursorCreatedAt ?? null;
    // Freeze one finite inventory epoch. Sessions inserted after this high-water mark
    // are not silently skipped by an ID cursor; maintenance can start a new epoch later.
    const highWater = inventory?.sessionHighWaterId && inventory.sessionHighWaterCreatedAt
        ? { id: inventory.sessionHighWaterId, createdAt: inventory.sessionHighWaterCreatedAt }
        : await db.session.findFirst({ where: { accountId }, select: { id: true, createdAt: true }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
    if (!highWater) {
        await db.attachmentAccountInventory.upsert({ where: { accountId }, update: { reconciledAt: new Date() }, create: { accountId, reconciledAt: new Date() } });
        return;
    }
    const afterCursor = cursor && cursorCreatedAt ? { OR: [{ createdAt: { gt: cursorCreatedAt } }, { createdAt: cursorCreatedAt, id: { gt: cursor } }] } : {};
    const throughHighWater = { OR: [{ createdAt: { lt: highWater.createdAt } }, { createdAt: highWater.createdAt, id: { lte: highWater.id } }] };
    const sessions = await db.session.findMany({ where: { accountId, AND: [throughHighWater, afterCursor] },
        select: { id: true, createdAt: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: 26 });
    const batch = sessions.slice(0, 25);
    const objects: { sessionId: string; ref: string; size: number }[] = [];
    try {
        for (const session of batch) {
            for (const object of await store.list(`sessions/${session.id}/attachments`, MAX_INVENTORY_OBJECTS - objects.length)) {
                if (!Number.isSafeInteger(object.size) || object.size < 0 || object.size > 2_147_483_647) throw new Error('Invalid historical object size');
                objects.push({ sessionId: session.id, ...object });
            }
        }
    } catch { throw new AttachmentUploadError(503, 'Attachment inventory requires maintenance'); }
    await inTx(async (tx) => {
        const current = await tx.attachmentAccountInventory.findUnique({ where: { accountId } });
        if (current?.reconciledAt || (current?.sessionCursor ?? null) !== cursor || (current?.sessionCursorCreatedAt?.getTime() ?? null) !== (cursorCreatedAt?.getTime() ?? null)) return;
        const liveSessions = new Set((await tx.session.findMany({ where: { accountId, id: { in: batch.map(s => s.id) } }, select: { id: true } })).map(s => s.id));
        for (const object of objects) {
            if (!liveSessions.has(object.sessionId)) continue;
            await tx.attachmentUpload.upsert({ where: { ref: object.ref }, update: {}, create: {
                accountId, sessionId: object.sessionId, ref: object.ref, declaredBytes: object.size,
                nonceHash: '', status: 'committed', expiresAt: new Date(0),
            } });
        }
        const last = batch.at(-1);
        const progress = {
            sessionCursor: last?.id ?? cursor,
            sessionCursorCreatedAt: last?.createdAt ?? cursorCreatedAt,
            sessionHighWaterId: highWater.id,
            sessionHighWaterCreatedAt: highWater.createdAt,
            reconciledAt: sessions.length <= 25 ? new Date() : null,
        };
        await tx.attachmentAccountInventory.upsert({ where: { accountId }, update: progress, create: { accountId, ...progress } });
    });
    if (!(await db.attachmentAccountInventory.findUnique({ where: { accountId } }))?.reconciledAt) {
        throw new AttachmentUploadError(503, 'Attachment inventory in progress; retry request');
    }
}

// Coalesce concurrent first uploads. Keep each transaction bounded and yield on slow stores.
const scanning = new Map<string, Promise<void>>();
async function prepareInventory(accountId: string) {
    const current = scanning.get(accountId);
    if (current) return current;
    const work = (async () => {
        const deadline = Date.now() + 1500;
        for (let page = 0; ; page++) {
            try {
                await reconcileAttachmentInventory(accountId);
                return;
            } catch (error) {
                if (!(error instanceof AttachmentUploadError) || error.message !== 'Attachment inventory in progress; retry request'
                    || page >= 9 || Date.now() >= deadline) throw error;
            }
        }
    })();
    scanning.set(accountId, work);
    try { await work; } finally { scanning.delete(accountId); }
}

export async function reserveAttachment(accountId: string, sessionId: string, declaredBytes: number, remote: boolean) {
    await prepareInventory(accountId);
    const nonce = randomBytes(32).toString('base64url');
    const id = randomUUID();
    const ref = `sessions/${sessionId}/attachments/${id}.enc`;
    const expiresAt = new Date(Date.now() + UPLOAD_TTL_MS);
    const record = await inTx(async (tx) => {
        if (!await tx.session.findFirst({ where: { id: sessionId, accountId }, select: { id: true } })) throw new AttachmentUploadError(404, 'Session not found');
        const usage = await tx.attachmentUpload.aggregate({ where: { accountId }, _sum: { declaredBytes: true }, _count: true });
        const ready = !!(await tx.attachmentAccountInventory.findUnique({ where: { accountId } }))?.reconciledAt;
        if (!attachmentBudgetAllows(ready, usage._sum.declaredBytes ?? 0, usage._count, declaredBytes,
            quota('AGENTHUB_QUOTA_ATTACHMENT_BYTES', 1024 ** 3), quota('AGENTHUB_QUOTA_ATTACHMENT_COUNT', 1000))) {
            throw new AttachmentUploadError(429, 'Attachment storage quota exceeded');
        }
        const upload = await tx.attachmentUpload.create({ data: { id, accountId, sessionId, ref,
            stagingRef: remote ? `attachment-staging/${id}` : null, declaredBytes, nonceHash: digest(nonce), expiresAt } });
        await tx.storageCleanupTask.create({ data: { id: `upload:${id}`, kind: 'upload', target: id,
            availableAt: new Date(expiresAt.getTime() + UPLOAD_SETTLE_MS) } });
        return upload;
    });
    return { record, token: `${id}.${nonce}` };
}

async function claimUpload(ref: string, accountId?: string, token?: string) {
    return inTx(async (tx) => {
        const record = await tx.attachmentUpload.findUnique({ where: { ref } });
        if (!record || (accountId && record.accountId !== accountId)) throw new AttachmentUploadError(403, 'Invalid upload capability');
        if (token) {
            const dot = token.indexOf('.');
            if (token.slice(0, dot) !== record.id || !validateUploadCapability(record, digest(token.slice(dot + 1)), Date.now())) throw new AttachmentUploadError(403, 'Invalid or expired upload capability');
        } else if (!accountId || record.status !== 'reserved' || record.expiresAt.getTime() <= Date.now()) {
            throw new AttachmentUploadError(409, 'Upload already completed or expired');
        }
        if (!await tx.session.findFirst({ where: { id: record.sessionId, accountId: record.accountId }, select: { id: true } })) throw new AttachmentUploadError(404, 'Session not found');
        const claim = await tx.attachmentUpload.updateMany({ where: { id: record.id, status: 'reserved' }, data: { status: 'uploading' } });
        if (claim.count !== 1) throw new AttachmentUploadError(409, 'Upload already claimed');
        return record;
    });
}
async function commitUpload(id: string) {
    await inTx(async (tx) => {
        const record = await tx.attachmentUpload.findUniqueOrThrow({ where: { id } });
        if (!await tx.session.findFirst({ where: { id: record.sessionId, accountId: record.accountId }, select: { id: true } }) || record.expiresAt.getTime() <= Date.now()) {
            throw new AttachmentUploadError(409, 'Upload session deleted or capability expired');
        }
        const committed = await tx.attachmentUpload.updateMany({ where: { id, status: 'uploading' }, data: { status: 'committed' } });
        if (committed.count !== 1) throw new AttachmentUploadError(409, 'Upload no longer active');
    });
}
export async function uploadLocalAttachment(ref: string, token: string, bytes: Buffer, store: AttachmentObjectStore = attachmentObjectStore) {
    const record = await claimUpload(ref, undefined, token);
    // The pre-created durable task survives process crash, object success followed by DB failure,
    // and deletion races. Quota is held until cleanup actually succeeds.
    if (bytes.length !== record.declaredBytes) throw new AttachmentUploadError(413, 'Attachment size differs from reservation');
    await store.put(ref, bytes);
    await commitUpload(record.id);
}
export async function completeRemoteAttachment(ref: string, accountId: string, store: AttachmentObjectStore = attachmentObjectStore) {
    const existing = await db.attachmentUpload.findUnique({ where: { ref } });
    if (existing?.accountId === accountId && existing.status === 'committed') {
        // A replay is idempotent only while the original account/session still owns the final object.
        if (!await db.session.findFirst({ where: { id: existing.sessionId, accountId }, select: { id: true } })) {
            throw new AttachmentUploadError(404, 'Session not found');
        }
        return;
    }
    const record = await claimUpload(ref, accountId);
    if (!record.stagingRef) throw new AttachmentUploadError(400, 'Not a remote upload');
    const staged = await store.stat(record.stagingRef);
    if (staged.size !== record.declaredBytes) throw new AttachmentUploadError(413, 'Attachment size differs from reservation');
    await store.promote(record.stagingRef, ref, staged.etag);
    if ((await store.stat(ref)).size !== record.declaredBytes) throw new AttachmentUploadError(413, 'Final attachment size differs from reservation');
    await commitUpload(record.id);
}
export async function attachmentReady(accountId: string, sessionId: string, ref: string) {
    await reconcileAttachmentInventory(accountId);
    return !!await db.attachmentUpload.findFirst({ where: { accountId, sessionId, ref, status: 'committed' }, select: { id: true } });
}
export async function enqueueSessionAttachmentCleanup(tx: Tx, sessionId: string) {
    await tx.attachmentUpload.updateMany({ where: { sessionId }, data: { status: 'deleting' } });
    // Wait out every issued staging POST before removing the prefix; per-upload tasks cover staging.
    await tx.storageCleanupTask.upsert({ where: { id: `session:${sessionId}` }, update: {}, create: {
        id: `session:${sessionId}`, kind: 'session', target: sessionId,
        availableAt: new Date(Date.now() + UPLOAD_TTL_MS + UPLOAD_SETTLE_MS),
    } });
}
