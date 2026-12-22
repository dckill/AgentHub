import { randomUUID } from 'node:crypto';
import { db } from './db';
import { attachmentObjectStore, type AttachmentObjectStore } from './attachmentObjectStore';
import { onShutdown } from '@/utils/shutdown';
import { log } from '@/utils/log';

const CLEANUP_LEASE_MS = 120_000;
const CLEANUP_DEADLINE_MS = 30_000;
const inFlight = new Map<string, Promise<void>>();
class CleanupDeadlineError extends Error {}
type LeaseHealth = { failure?: unknown; renewal?: Promise<void> };
function backoff(attempts: number) { return new Date(Date.now() + Math.min(3600_000, 1000 * 2 ** Math.min(attempts + 1, 12))); }
async function releaseFailedLease(id: string, leaseToken: string, attempts: number, error: unknown) {
    await db.storageCleanupTask.updateMany({ where: { id, leaseToken }, data: { leaseUntil: null, leaseToken: null, availableAt: backoff(attempts), lastError: error instanceof Error ? error.message.slice(0, 300) : 'Storage cleanup failed' } });
}
async function acknowledgeCleanup(task: { id: string; kind: string; target: string }, leaseToken: string) {
    await db.$transaction(async (tx) => {
        const owned = await tx.storageCleanupTask.deleteMany({ where: { id: task.id, leaseToken } });
        if (!owned.count) return;
        if (task.kind === 'upload') await tx.attachmentUpload.deleteMany({ where: { id: task.target, status: 'deleting' } });
        else await tx.attachmentUpload.deleteMany({ where: { sessionId: task.target, status: 'deleting' } });
    });
}
async function executeCleanup(task: { kind: string; target: string }, store: AttachmentObjectStore, signal: AbortSignal) {
    if (task.kind === 'upload') {
        const upload = await db.attachmentUpload.findUnique({ where: { id: task.target } });
        if (!upload) { await store.remove(`attachment-staging/${task.target}`, signal); return; }
        if (upload.status !== 'committed') {
            await db.attachmentUpload.updateMany({ where: { id: upload.id, status: { not: 'committed' } }, data: { status: 'deleting' } });
            const latest = await db.attachmentUpload.findUnique({ where: { id: upload.id } });
            if (latest?.status === 'committed') throw new Error('Upload committed during cleanup; retry');
            await store.remove(upload.ref, signal);
        }
        if (upload.stagingRef) await store.remove(upload.stagingRef, signal);
        return;
    }
    if (task.kind === 'session') { await store.removePrefix(`sessions/${task.target}/attachments`, signal); return; }
    throw new Error('Unknown storage cleanup kind');
}
/** A deadline only stops waiting; it never relinquishes a live lease or accounted bytes. */
export async function runStorageCleanupBatch(store: AttachmentObjectStore = attachmentObjectStore, signal?: AbortSignal) {
    const tasks = await db.storageCleanupTask.findMany({ where: { availableAt: { lte: new Date() }, OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }] }, orderBy: { availableAt: 'asc' }, take: 10 });
    for (const task of tasks) {
        if (signal?.aborted) break;
        if (inFlight.has(task.id)) continue;
        const leaseToken = randomUUID();
        const claimed = await db.storageCleanupTask.updateMany({ where: { id: task.id, OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }] }, data: { leaseToken, leaseUntil: new Date(Date.now() + CLEANUP_LEASE_MS), attempts: { increment: 1 } } });
        if (!claimed.count) continue;
        const abort = new AbortController();
        const forwardAbort = () => abort.abort(signal?.reason);
        signal?.addEventListener('abort', forwardAbort, { once: true });
        // A failed renewal means this worker can no longer prove it owns the task.
        // Keep the task in-flight until the object operation settles, then leave it
        // unacknowledged so another owner can safely retry it after the lease window.
        const leaseHealth: LeaseHealth = {};
        const renewLease = () => {
            if (leaseHealth.failure) return;
            leaseHealth.renewal = (async () => {
                try {
                    const renewed = await db.storageCleanupTask.updateMany({ where: { id: task.id, leaseToken }, data: { leaseUntil: new Date(Date.now() + CLEANUP_LEASE_MS) } });
                    if (!renewed.count) throw new Error('Storage cleanup lease is no longer owned by this worker');
                } catch (error) {
                    leaseHealth.failure ??= error;
                    abort.abort(error);
                    log({ module: 'storage-cleanup', error, taskId: task.id }, 'Storage cleanup lease heartbeat failed; aborting unacknowledged operation');
                }
            })();
        };
        const heartbeat = setInterval(renewLease, Math.floor(CLEANUP_LEASE_MS / 3));
        heartbeat.unref();
        const settled = (async () => {
            try {
                await executeCleanup(task, store, abort.signal);
                // No new renewal may begin after this point.  Awaiting the one
                // already in flight closes the race between cleanup completion and
                // a rejected heartbeat before acknowledging the durable task.
                clearInterval(heartbeat);
                await leaseHealth.renewal;
                if (leaseHealth.failure) throw leaseHealth.failure;
                await acknowledgeCleanup(task, leaseToken);
            } catch (error) {
                await releaseFailedLease(task.id, leaseToken, task.attempts, leaseHealth.failure ?? error);
            } finally {
                clearInterval(heartbeat);
                signal?.removeEventListener('abort', forwardAbort);
                inFlight.delete(task.id);
            }
        })();
        inFlight.set(task.id, settled);
        let deadline: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([settled, new Promise<never>((_, reject) => { deadline = setTimeout(() => reject(new CleanupDeadlineError('Storage cleanup deadline exceeded; operation remains leased')), CLEANUP_DEADLINE_MS); deadline.unref(); })]);
        } catch (error) {
            if (!(error instanceof CleanupDeadlineError)) log({ module: 'storage-cleanup', error, taskId: task.id }, 'Storage cleanup task failed');
        } finally { if (deadline) clearTimeout(deadline); }
    }
}
async function drainInFlightForShutdown() {
    const outstanding = [...inFlight.entries()];
    if (!outstanding.length) return;
    const timeout = new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), CLEANUP_DEADLINE_MS));
    if (await Promise.race([Promise.allSettled(outstanding.map(([, pending]) => pending)).then(() => 'done' as const), timeout]) !== 'timeout') return;
    await Promise.allSettled(outstanding.map(([id]) => db.storageCleanupTask.updateMany({ where: { id }, data: { lastError: 'Shutdown drain pending; cleanup lease retained' } })));
    log({ module: 'storage-cleanup', taskIds: outstanding.map(([id]) => id) }, 'Storage cleanup shutdown left leased operations in flight');
}
export function startStorageCleanup() {
    const abort = new AbortController();
    let running: Promise<void> | undefined;
    const tick = () => { if (running || abort.signal.aborted) return; running = runStorageCleanupBatch(attachmentObjectStore, abort.signal).catch(error => log({ module: 'storage-cleanup', error }, 'Storage cleanup batch failed')).finally(() => { running = undefined; }); };
    const timer = setInterval(tick, 30_000);
    timer.unref(); tick();
    onShutdown('storage-cleanup', async () => { clearInterval(timer); abort.abort(); await running; await drainInFlightForShutdown(); });
}
