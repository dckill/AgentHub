import type { Server } from 'socket.io';
import type { ActivityCache } from './sessionCache';

const event = 'agenthub:session-presence-invalidated';
let cluster: Server | undefined;

// Server-only Redis adapter event. Never forward presence or decrypted state.
// Re-read the committed row on the next heartbeat so reordered notifications
// cannot themselves resurrect or deactivate a session.
export function bindSessionInvalidation(io: Server, cache: ActivityCache) {
    cluster = io;
    const invalidate = (id: string, accountId: string) => {
        cache.invalidateSession(id, accountId);
        cache.resumeSessionUpdates(id);
    };
    io.on(event, invalidate);
    return () => {
        io.off(event, invalidate);
        if (cluster === io) cluster = undefined;
    };
}

export function notifySessionInvalidation(id: string, accountId: string) {
    if (!cluster) return;
    try {
        cluster.serverSideEmit(event, id, accountId);
    } catch {
        // The local mutation already committed. Other replicas also have
        // bounded cache lifetimes when Redis cannot carry an invalidation.
        console.warn('[session-cache] Unable to publish cross-replica invalidation');
    }
}
