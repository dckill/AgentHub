import { beginOfficialWorkbenchRead } from './officialWorkbench';
import type { ListOfficialCodexThreadsOptions, OfficialCodexThread } from './officialThreads';
import type { Machine, Session } from './storageTypes';
import type { ProjectListViewItem } from './storageProjection';
import { buildOfficialDiscoveryScopes, isPathInProjectScope } from './sessionWorkbench';

type RefreshOfficialThreadsDependencies = {
    listOfficialThreads?: (
        machineId: string,
        options: ListOfficialCodexThreadsOptions,
    ) => Promise<OfficialCodexThread[]>;
    applyOfficialThreads?: (machineId: string, threads: OfficialCodexThread[]) => void;
    archiveOfficialMirrors?: (machineId: string, sessions: Record<string, Session>) => Promise<unknown>;
};

const reads = new Map<string, Promise<OfficialCodexThread[]>>();

type RefreshOfficialThreadsInput = RefreshOfficialThreadsDependencies & {
    generation?: number;
    projectItems: ProjectListViewItem[] | null;
    machines: Machine[];
    sessions?: Record<string, Session>;
    isCurrent?: () => boolean;
};

type RefreshProjectSessionListInput = {
    projectItems: ProjectListViewItem[] | null;
    machines: Machine[];
    refreshSessions?: () => Promise<unknown>;
    refreshMachines?: () => Promise<unknown>;
    invalidateGitStatus?: (sessionId: string) => void;
    refreshOfficialThreads?: (input: {
        projectItems: ProjectListViewItem[] | null;
        machines: Machine[];
    }) => Promise<unknown>;
    isCurrent?: () => boolean;
};

export function collectProjectSessionIds(projectItems: ProjectListViewItem[] | null): string[] {
    if (!projectItems) {
        return [];
    }

    const sessionIds: string[] = [];
    for (const item of projectItems) {
        if (item.type !== 'project-group') {
            continue;
        }

        const session =
            item.project.activeSessions[0] ?? item.project.inactiveSessions?.[0] ?? item.project.archivedSessions[0];
        if (session?.id) {
            sessionIds.push(session.id);
        }
    }

    return sessionIds;
}

export function buildOfficialDiscoveryScopesForProjectList(
    projectItems: ProjectListViewItem[] | null,
    machines: Machine[],
) {
    if (!projectItems) {
        return [];
    }

    const activeMachineIds = new Set(machines.filter((machine) => machine.active).map((machine) => machine.id));

    return buildOfficialDiscoveryScopes(
        projectItems
            .filter((item) => item.type === 'project-group')
            .map((item) => ({
                machineId: item.project.machineId,
                path: item.project.path,
            })),
        activeMachineIds,
    );
}

export async function refreshOfficialThreadsForProjectList(input: RefreshOfficialThreadsInput): Promise<void> {
    const isCurrent = input.isCurrent ?? (() => true);
    const listOfficialThreads =
        input.listOfficialThreads ??
        (async (machineId: string, options: ListOfficialCodexThreadsOptions) => {
            const [{ listOfficialCodexThreads }, { storage }, { sync }] = await Promise.all([
                import('./officialThreads'),
                import('./storage'),
                import('./sync'),
            ]);
            const account = input.generation ?? sync.getAccountGeneration();
            return listOfficialCodexThreads(
                machineId,
                options,
                () => storage.getState().officialCodexThreads[machineId] ?? [],
                () => account !== null && sync.getAccountGeneration() === account,
            );
        });
    const storageModule =
        input.applyOfficialThreads && input.sessions && input.archiveOfficialMirrors ? null : await import('./storage');
    const applyOfficialThreads =
        input.applyOfficialThreads ??
        ((machineId, threads) => {
            storageModule!.storage.getState().applyOfficialCodexThreads(machineId, threads);
        });
    const archiveOfficialMirrors =
        input.archiveOfficialMirrors ??
        (async (machineId, mirrorSessions) => {
            const { archiveArchivedOfficialCodexMirrorsForMachine } = await import('./officialArchiveSync');
            return archiveArchivedOfficialCodexMirrorsForMachine(machineId, mirrorSessions, {
                isCurrent,
                currentSessions: () => storageModule?.storage.getState().sessions ?? mirrorSessions,
            });
        });
    const sessions = input.sessions ?? storageModule!.storage.getState().sessions;
    const scopes = buildOfficialDiscoveryScopesForProjectList(input.projectItems, input.machines);
    const scopesByMachineId = new Map(scopes.map((scope) => [scope.machineId, scope]));

    const refreshMachine = async (machine: Machine) => {
        if (!isCurrent()) {
            return;
        }
        if (!machine.active) {
            return;
        }

        const providers = (['codex', 'claude'] as const).filter(
            (provider) => machine.metadata?.cliAvailability?.[provider],
        );
        if (!providers.length) {
            return;
        }

        const scope = scopesByMachineId.get(machine.id);
        if (!scope || scope.paths.length === 0) {
            return;
        }

        const reader = beginOfficialWorkbenchRead(machine.id);
        try {
            const key = JSON.stringify([
                input.generation,
                machine.id,
                [...scope.paths].sort(),
                !!machine.metadata?.cliAvailability?.codex,
                !!machine.metadata?.cliAvailability?.claude,
            ]);
            const read = () =>
                listOfficialThreads(machine.id, {
                    paths: scope.paths,
                    providers,
                    limit: 50,
                });
            let pendingRead = input.generation === undefined ? undefined : reads.get(key);
            if (!pendingRead) {
                pendingRead = read();
                if (input.generation !== undefined) {
                    pendingRead = pendingRead.finally(() => reads.delete(key));
                    reads.set(key, pendingRead);
                }
            }
            const threads = await pendingRead;
            if (!isCurrent()) {
                return;
            }
            const scopedThreads = threads.filter(
                (thread) =>
                    reader.accepts(thread) &&
                    thread.machineId === machine.id &&
                    providers.includes(thread.provider ?? 'codex') &&
                    scope.paths.some((path) => isPathInProjectScope(thread.cwd, path)),
            );
            applyOfficialThreads(machine.id, scopedThreads);

            if (isCurrent() && machine.metadata?.cliAvailability?.codex) {
                await archiveOfficialMirrors(machine.id, sessions);
            }
        } catch (error) {
            console.warn(
                `Failed to refresh official threads for machine ${machine.id}; keeping the last successful list`,
                error,
            );
        } finally {
            reader.finish();
        }
    };

    // Bound simultaneous RPCs and let responsive machines update independently.
    const pending = input.machines.values();
    const worker = async () => {
        for (const machine of pending) {
            if (!isCurrent()) return;
            await refreshMachine(machine);
        }
    };
    await Promise.all(Array.from({ length: Math.min(4, input.machines.length) }, worker));
}

export async function refreshProjectSessionList(input: RefreshProjectSessionListInput): Promise<void> {
    const isCurrent = input.isCurrent ?? (() => true);
    const syncModule = input.refreshSessions && input.refreshMachines ? null : await import('./sync');
    const refreshSessions = input.refreshSessions ?? syncModule!.sync.refreshSessions;
    const refreshMachines = input.refreshMachines ?? syncModule!.sync.refreshMachines;
    const gitStatusModule = input.invalidateGitStatus ? null : await import('./gitStatusSync');
    const invalidateGitStatus =
        input.invalidateGitStatus ??
        ((sessionId) => {
            gitStatusModule!.gitStatusSync.getSync(sessionId).invalidate();
        });
    const refreshOfficialThreads =
        input.refreshOfficialThreads ??
        ((refreshInput) =>
            refreshOfficialThreadsForProjectList({
                ...refreshInput,
                generation: syncModule?.sync.getAccountGeneration() ?? undefined,
                isCurrent,
            }));

    await Promise.all([refreshSessions(), refreshMachines()]);

    if (!isCurrent()) {
        return;
    }

    for (const sessionId of collectProjectSessionIds(input.projectItems)) {
        if (!isCurrent()) {
            return;
        }
        invalidateGitStatus(sessionId);
    }

    if (!isCurrent()) {
        return;
    }
    await refreshOfficialThreads({
        projectItems: input.projectItems,
        machines: input.machines,
    });
}
