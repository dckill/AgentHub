import { decodeBase64 } from '@/api/encryption';
import type { PersistedSession } from '@/persistence';
import type { TrackedSession } from './types';

export const SESSION_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

export function restoreSession(id: string, saved?: PersistedSession): TrackedSession | undefined {
    if (!saved) return;
    const { metadata, savedAt, encryptionKey, ...rest } = saved;
    const key = decodeBase64(encryptionKey);
    if (key.length !== 32) return;
    return {
        startedBy: 'persisted',
        agentHubSessionId: id,
        agenthubSessionMetadataFromLocalWebhook: metadata,
        encryption: { ...rest, encryptionKey: key },
        pid: 0,
    };
}

type Revision = { runnerEpoch?: number; metadataVersion: number };
export function olderSessionRevision(next: Revision, previous?: Revision) {
    if (!previous) return false;
    const epoch = next.runnerEpoch ?? 0;
    const current = previous.runnerEpoch ?? 0;
    return epoch < current || (epoch === current && next.metadataVersion < previous.metadataVersion);
}
