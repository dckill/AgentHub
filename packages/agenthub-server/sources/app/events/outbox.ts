import { db } from "@/storage/db";
import type { Tx } from "@/storage/inTx";
import { randomKeyNaked } from "@/utils/randomKeyNaked";
import { eventRouter, type RecipientFilter, type UpdatePayload } from "./eventRouter";
import { log } from "@/utils/log";

const LEASE_MS = 30_000;
const MAX_BACKOFF_MS = 5 * 60_000;

type OutboxUpdate = { userId: string; payload: UpdatePayload; recipientFilter: RecipientFilter };

export async function enqueueUpdate(tx: Pick<Tx, 'outboxEvent'>, event: OutboxUpdate): Promise<void> {
    await tx.outboxEvent.create({ data: {
        id: `update:${randomKeyNaked(18)}`,
        kind: 'update',
        payload: event as any,
    } });
}

function retryAt(attempts: number): Date {
    return new Date(Date.now() + Math.min(MAX_BACKOFF_MS, 1000 * 2 ** Math.min(attempts, 8)));
}

async function dispatch(kind: string, payload: unknown): Promise<void> {
    if (kind !== 'update') throw new Error(`Unsupported outbox event kind: ${kind}`);
    const event = payload as OutboxUpdate;
    eventRouter.emitUpdate(event);
}

export async function runOutboxBatch(): Promise<void> {
    const now = new Date();
    const events = await db.outboxEvent.findMany({
        where: { deliveredAt: null, availableAt: { lte: now }, OR: [{ leaseUntil: null }, { leaseUntil: { lt: now } }] },
        orderBy: { createdAt: 'asc' }, take: 50,
    });
    for (const event of events) {
        const leaseToken = randomKeyNaked(18);
        const claimed = await db.outboxEvent.updateMany({ where: {
            id: event.id, deliveredAt: null, OR: [{ leaseUntil: null }, { leaseUntil: { lt: new Date() } }],
        }, data: { leaseToken, leaseUntil: new Date(Date.now() + LEASE_MS), attempts: { increment: 1 } } });
        if (claimed.count !== 1) continue;
        try {
            await dispatch(event.kind, event.payload);
            await db.outboxEvent.updateMany({ where: { id: event.id, leaseToken }, data: { deliveredAt: new Date(), leaseToken: null, leaseUntil: null, lastError: null } });
        } catch (error) {
            await db.outboxEvent.updateMany({ where: { id: event.id, leaseToken }, data: { leaseToken: null, leaseUntil: null, availableAt: retryAt(event.attempts + 1), lastError: String(error).slice(0, 1000) } });
            log({ module: 'outbox', eventId: event.id, error }, 'Outbox delivery failed');
        }
    }
}

export function startOutbox() {
    let running: Promise<void> | undefined;
    const tick = () => { if (!running) running = runOutboxBatch().catch(error => log({ module: 'outbox', error }, 'Outbox batch failed')).finally(() => { running = undefined; }); };
    const timer = setInterval(tick, 5_000);
    timer.unref();
    tick();
    return () => clearInterval(timer);
}
