import { db } from '@/storage/db';
import { log } from '@/utils/log';

const RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const BATCH_SIZE = 500;

type SyncEventStore = {
    accountSyncEvent: {
        findMany: (args: any) => Promise<Array<{ id: string }>>;
        deleteMany: (args: any) => Promise<{ count: number }>;
    };
};

/** Remove only one oldest batch so cleanup cannot monopolize the database. */
export async function runSyncEventRetention(store: SyncEventStore = db, now = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - RETENTION_MS);
    const events = await store.accountSyncEvent.findMany({
        where: { createdAt: { lt: cutoff } },
        orderBy: { createdAt: 'asc' },
        take: BATCH_SIZE,
        select: { id: true },
    });
    if (!events.length) return 0;
    const result = await store.accountSyncEvent.deleteMany({ where: { id: { in: events.map((event) => event.id) } } });
    return result.count;
}

/** Start serialized, bounded retention work and return its shutdown hook. */
export function startSyncEventRetention(): () => void {
    let running: Promise<void> | undefined;
    const tick = () => {
        if (running) return;
        running = runSyncEventRetention()
            .then((deleted) => { if (deleted) log({ module: 'sync-event-retention', deleted }, 'Deleted expired sync events'); })
            .catch((error) => log({ module: 'sync-event-retention', error }, 'Sync event retention failed'))
            .finally(() => { running = undefined; });
    };
    const timer = setInterval(tick, 60 * 60 * 1000);
    timer.unref();
    tick();
    return () => clearInterval(timer);
}
