import type { Session } from './storageTypes';

type SnapshotSession = Omit<Session, 'presence'> & { presence?: 'online' | number };

type SessionSnapshotInput = {
    rawSessionIds: string[];
    decryptedSessions: SnapshotSession[];
    existingSessions: Record<string, Session>;
    existingSessionIdsAtStart?: string[];
};

function mergeWithNewerLocalState(existing: Session | undefined, incoming: SnapshotSession): SnapshotSession {
    if (!existing) return incoming;

    const keepExistingMetadata = existing.metadataVersion > incoming.metadataVersion;
    const keepExistingAgentState = existing.agentStateVersion > incoming.agentStateVersion;
    // Epoch is server ordered. Device timestamps may run ahead of the
    // server after an optimistic archive, or behind after a reconnect.
    const epochDelta =
        existing.runnerEpoch !== undefined && incoming.runnerEpoch !== undefined
            ? incoming.runnerEpoch - existing.runnerEpoch
            : 0;
    const keepExistingActivity = epochDelta < 0 || (epochDelta === 0 && existing.activeAt > incoming.activeAt);
    const existingThinkingAt = existing.thinkingAt ?? 0;
    const incomingThinkingAt = incoming.thinkingAt ?? 0;

    return {
        ...incoming,
        runnerEpoch: epochDelta < 0 ? existing.runnerEpoch : (incoming.runnerEpoch ?? existing.runnerEpoch),
        seq: Math.max(existing.seq, incoming.seq),
        updatedAt: Math.max(existing.updatedAt, incoming.updatedAt),
        ...(keepExistingMetadata ? { metadata: existing.metadata, metadataVersion: existing.metadataVersion } : {}),
        ...(keepExistingAgentState
            ? { agentState: existing.agentState, agentStateVersion: existing.agentStateVersion }
            : {}),
        ...(keepExistingActivity
            ? { active: existing.active, activeAt: existing.activeAt, presence: existing.presence }
            : {}),
        ...(epochDelta < 0 || (epochDelta === 0 && existingThinkingAt > incomingThinkingAt)
            ? { thinking: existing.thinking, thinkingAt: existing.thinkingAt }
            : {}),
    };
}

/** Reconcile a full snapshot without interpreting transport/decryption failures as deletes. */
export function reconcileSessionSnapshot(input: SessionSnapshotInput): SnapshotSession[] {
    if (input.rawSessionIds.length === 0 && Object.keys(input.existingSessions).length > 0) {
        return Object.values(input.existingSessions);
    }

    // A non-empty server snapshot with no decryptable records is a transport
    // or key failure, not evidence that every local session was deleted.
    if (
        input.rawSessionIds.length > 0 &&
        input.decryptedSessions.length === 0 &&
        Object.keys(input.existingSessions).length > 0
    ) {
        return Object.values(input.existingSessions);
    }

    const decryptedById = new Map(input.decryptedSessions.map((session) => [session.id, session]));
    const reconciled: SnapshotSession[] = [];
    const idsAtStart = new Set(input.existingSessionIdsAtStart ?? Object.keys(input.existingSessions));
    const rawIds = new Set(input.rawSessionIds);
    const partial = [...rawIds].some((id) => !decryptedById.has(id));
    for (const sessionId of rawIds) {
        if (idsAtStart.has(sessionId) && !input.existingSessions[sessionId]) continue;
        const decrypted = decryptedById.get(sessionId);
        if (decrypted) {
            reconciled.push(mergeWithNewerLocalState(input.existingSessions[sessionId], decrypted));
        } else if (input.existingSessions[sessionId]) {
            reconciled.push(input.existingSessions[sessionId]);
        }
    }

    for (const existing of Object.values(input.existingSessions)) {
        if ((partial || !idsAtStart.has(existing.id)) && !rawIds.has(existing.id)) {
            reconciled.push(existing);
        }
    }
    return reconciled;
}
