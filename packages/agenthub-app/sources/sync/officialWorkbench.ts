import type { OfficialCodexThread } from './officialThreads';

export function getOfficialThreadWorkbenchId(thread: Pick<OfficialCodexThread, 'id' | 'provider'>): string {
    return (thread.provider ?? 'codex') === 'claude' ? `claude:${thread.id}` : thread.id;
}

export function removeOfficialThreadsFromList(
    threads: OfficialCodexThread[],
    officialIds: readonly string[],
): OfficialCodexThread[] {
    const ids = new Set(officialIds);
    return threads.filter((thread) => !ids.has(getOfficialThreadWorkbenchId(thread)));
}

// A discovery request started before a hide may still return the old snapshot.
// Keep only in-flight readers, so a later explicit unhide can take effect immediately.
const readers = new Set<{ machineId: string; removed: Set<string> }>();
export function beginOfficialWorkbenchRead(machineId: string) {
    const reader = { machineId, removed: new Set<string>() };
    readers.add(reader);
    return {
        accepts: (thread: OfficialCodexThread) => !reader.removed.has(getOfficialThreadWorkbenchId(thread)),
        finish: () => readers.delete(reader),
    };
}

export async function ignoreOfficialThreadsFromWorkbench(input: {
    machineId: string;
    officialIds: readonly string[];
    getThreads: (machineId: string) => OfficialCodexThread[];
    applyThreads: (machineId: string, threads: OfficialCodexThread[]) => void;
    ignoreThread?: (machineId: string, officialId: string) => Promise<void>;
    isCurrent?: () => boolean;
}): Promise<void> {
    const isCurrent = input.isCurrent ?? (() => true);
    const uniqueOfficialIds = Array.from(new Set(input.officialIds.filter(Boolean)));
    if (uniqueOfficialIds.length === 0) {
        return;
    }
    if (!isCurrent()) {
        return;
    }

    const previous = input.getThreads(input.machineId);
    const next = removeOfficialThreadsFromList(previous, uniqueOfficialIds);
    input.applyThreads(input.machineId, next);

    const pending = new Set(uniqueOfficialIds);
    try {
        const ignoreThread = input.ignoreThread ?? (await import('./officialThreads')).ignoreOfficialCodexThread;
        for (const officialId of uniqueOfficialIds) {
            if (!isCurrent()) {
                return;
            }
            await ignoreThread(input.machineId, officialId);
            if (!isCurrent()) return;
            pending.delete(officialId);
            for (const reader of readers) {
                if (reader.machineId === input.machineId) reader.removed.add(officialId);
            }
            const latest = input.getThreads(input.machineId);
            if (latest.some((row) => getOfficialThreadWorkbenchId(row) === officialId)) {
                input.applyThreads(input.machineId, removeOfficialThreadsFromList(latest, [officialId]));
            }
        }
    } catch (error) {
        if (isCurrent()) {
            // Reconcile only unconfirmed removals with the latest discovery snapshot.
            const latest = input.getThreads(input.machineId);
            const present = new Set(latest.map(getOfficialThreadWorkbenchId));
            const restore = previous.filter((thread) => {
                const id = getOfficialThreadWorkbenchId(thread);
                return pending.has(id) && !present.has(id);
            });
            const confirmed = uniqueOfficialIds.filter((id) => !pending.has(id));
            input.applyThreads(input.machineId, [...removeOfficialThreadsFromList(latest, confirmed), ...restore]);
        }
        throw error;
    }
}
