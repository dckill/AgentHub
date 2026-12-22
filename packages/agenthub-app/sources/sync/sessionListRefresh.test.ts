import { describe, expect, it, vi } from 'vitest';
import {
    collectProjectSessionIds,
    refreshOfficialThreadsForProjectList,
    refreshProjectSessionList,
} from './sessionListRefresh';
import type { Machine, Session } from './storageTypes';
import type { ProjectGroupData, ProjectListViewItem, SessionRowData } from './storageProjection';

function machine(overrides: Partial<Machine> = {}): Machine {
    return {
        id: 'machine-1',
        seq: 1,
        createdAt: 10,
        updatedAt: 10,
        active: true,
        activeAt: 10,
        metadata: {
            host: 'devbox',
            platform: 'linux',
            agentHubCliVersion: '1.0.0',
            agentHubHomeDir: '/home/dev/.agenthub',
            homeDir: '/home/dev',
            cliAvailability: {
                codex: true,
                claude: true,
                detectedAt: 1,
            },
        },
        metadataVersion: 1,
        daemonState: null,
        daemonStateVersion: 1,
        ...overrides,
    };
}

function session(overrides: Partial<Session> = {}): Session {
    return {
        id: 'session-1',
        seq: 1,
        metadata: {
            machineId: 'machine-1',
            host: 'devbox',
            path: '/repo',
            homeDir: '/home/dev',
        },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 1,
        active: true,
        activeAt: 10,
        presence: 'online',
        thinking: false,
        thinkingAt: 0,
        createdAt: 10,
        updatedAt: 10,
        ...overrides,
    };
}

function sessionRow(overrides: Partial<SessionRowData> = {}): SessionRowData {
    return {
        id: 'session-1',
        name: 'Active',
        subtitle: '',
        flavor: null,
        state: 'thinking',
        hasDraft: false,
        active: true,
        machineId: 'machine-1',
        path: '/repo',
        homeDir: '/home/dev',
        completedTodosCount: 0,
        totalTodosCount: 0,
        hasUnviewedCompletion: false,
        ...overrides,
    };
}

function projectItem(overrides: Partial<ProjectGroupData> = {}): ProjectListViewItem {
    return {
        type: 'project-group',
        project: {
            key: 'machine-1:/repo',
            icon: 'terminal',
            displayName: 'repo',
            path: '/repo',
            displayPath: '~/repo',
            machineId: 'machine-1',
            machineName: 'devbox',
            branch: 'main',
            isWorktree: false,
            worktreeName: null,
            linesAdded: 0,
            linesRemoved: 0,
            archived: false,
            activeSessions: [],
            archivedSessions: [],
            officialCodexThreads: [],
            ...overrides,
        },
    };
}

describe('session list refresh helpers', () => {
    it('collects one representative session id for every visible project', () => {
        expect(
            collectProjectSessionIds([
                projectItem({ activeSessions: [sessionRow()] }),
                projectItem({
                    key: 'machine-1:/repo-2',
                    activeSessions: [],
                    archivedSessions: [
                        sessionRow({
                            id: 'archived-1',
                            name: 'Archived',
                            state: 'disconnected',
                            active: false,
                            path: '/repo-2',
                        }),
                    ],
                }),
                { type: 'machine-separator', machineId: 'machine-1', machineName: 'devbox' },
            ]),
        ).toEqual(['session-1', 'archived-1']);
    });

    it('refreshes sessions, machines, git status, and official desktop threads from manual status sync', async () => {
        const refreshSessions = vi.fn().mockResolvedValue(undefined);
        const refreshMachines = vi.fn().mockResolvedValue(undefined);
        const invalidateGitStatus = vi.fn();
        const refreshOfficialThreads = vi.fn().mockResolvedValue(undefined);

        await refreshProjectSessionList({
            projectItems: [projectItem({ activeSessions: [sessionRow()] })],
            machines: [machine()],
            refreshSessions,
            refreshMachines,
            invalidateGitStatus,
            refreshOfficialThreads,
        });

        expect(refreshSessions).toHaveBeenCalledTimes(1);
        expect(refreshMachines).toHaveBeenCalledTimes(1);
        expect(invalidateGitStatus).toHaveBeenCalledWith('session-1');
        expect(refreshOfficialThreads).toHaveBeenCalledWith({
            projectItems: expect.any(Array),
            machines: expect.any(Array),
        });
    });

    it('discovers official desktop sessions scoped to active projects', async () => {
        const listOfficialThreads = vi.fn().mockResolvedValue([
            {
                id: 'thread-1',
                machineId: 'machine-1',
                cwd: '/repo',
                title: 'Desktop session',
                updatedAt: 20,
                archived: false,
                provider: 'codex',
            },
            {
                id: 'thread-2',
                machineId: 'machine-1',
                cwd: '/other',
                title: 'Other',
                updatedAt: 21,
                archived: false,
                provider: 'codex',
            },
        ]);
        const applyOfficialThreads = vi.fn();
        const archiveOfficialMirrors = vi.fn().mockResolvedValue({ checkedThreadCount: 0, archivedSessionCount: 0 });

        await refreshOfficialThreadsForProjectList({
            projectItems: [projectItem()],
            machines: [machine()],
            sessions: {},
            listOfficialThreads,
            applyOfficialThreads,
            archiveOfficialMirrors,
        });

        expect(listOfficialThreads).toHaveBeenCalledWith('machine-1', {
            paths: ['/repo'],
            providers: ['codex', 'claude'],
            limit: 50,
        });
        expect(applyOfficialThreads).toHaveBeenCalledWith('machine-1', [
            expect.objectContaining({ id: 'thread-1', cwd: '/repo' }),
        ]);
        expect(archiveOfficialMirrors).toHaveBeenCalledWith('machine-1', {});
    });

    it('keeps the last successful official thread list when discovery temporarily fails', async () => {
        const applyOfficialThreads = vi.fn();

        await refreshOfficialThreadsForProjectList({
            projectItems: [projectItem()],
            machines: [machine()],
            sessions: {},
            listOfficialThreads: vi.fn().mockRejectedValue(new Error('RPC temporarily unavailable')),
            applyOfficialThreads,
            archiveOfficialMirrors: vi.fn(),
        });

        expect(applyOfficialThreads).not.toHaveBeenCalled();
    });

    it('does not apply official threads when the account generation becomes stale', async () => {
        const applyOfficialThreads = vi.fn();
        const archiveOfficialMirrors = vi.fn();
        const isCurrent = vi.fn(() => false);

        await refreshOfficialThreadsForProjectList({
            projectItems: [projectItem()],
            machines: [machine()],
            sessions: {},
            listOfficialThreads: vi.fn().mockResolvedValue([
                {
                    id: 'thread-1',
                    machineId: 'machine-1',
                    cwd: '/repo',
                    title: 'Desktop session',
                    updatedAt: 20,
                    archived: false,
                    provider: 'codex',
                },
            ]),
            applyOfficialThreads,
            archiveOfficialMirrors,
            isCurrent,
        });

        expect(isCurrent).toHaveBeenCalled();
        expect(applyOfficialThreads).not.toHaveBeenCalled();
        expect(archiveOfficialMirrors).not.toHaveBeenCalled();
    });

    it('stops the manual refresh before applying stale-account git or official results', async () => {
        const invalidateGitStatus = vi.fn();
        const refreshOfficialThreads = vi.fn().mockResolvedValue(undefined);
        const isCurrent = vi.fn(() => false);

        await refreshProjectSessionList({
            projectItems: [projectItem()],
            machines: [machine()],
            refreshSessions: vi.fn().mockResolvedValue(undefined),
            refreshMachines: vi.fn().mockResolvedValue(undefined),
            invalidateGitStatus,
            refreshOfficialThreads,
            isCurrent,
        });

        expect(isCurrent).toHaveBeenCalled();
        expect(invalidateGitStatus).not.toHaveBeenCalled();
        expect(refreshOfficialThreads).not.toHaveBeenCalled();
    });

    it('keeps cached official threads while a machine is transiently offline', async () => {
        const applyOfficialThreads = vi.fn();

        await refreshOfficialThreadsForProjectList({
            projectItems: [projectItem()],
            machines: [machine({ active: false })],
            sessions: {},
            listOfficialThreads: vi.fn(),
            applyOfficialThreads,
            archiveOfficialMirrors: vi.fn(),
        });

        expect(applyOfficialThreads).not.toHaveBeenCalled();
    });

    it('applies an authoritative successful empty official thread result', async () => {
        const applyOfficialThreads = vi.fn();

        await refreshOfficialThreadsForProjectList({
            projectItems: [projectItem()],
            machines: [machine()],
            sessions: {},
            listOfficialThreads: vi.fn().mockResolvedValue([]),
            applyOfficialThreads,
            archiveOfficialMirrors: vi.fn().mockResolvedValue(undefined),
        });

        expect(applyOfficialThreads).toHaveBeenCalledWith('machine-1', []);
    });
});

it('discovers a second machine before the first slow machine replies', async () => {
    let release!: () => void;
    const slow = new Promise<void>((resolve) => {
        release = resolve;
    });
    const apply = vi.fn();
    const work = refreshOfficialThreadsForProjectList({
        machines: [machine(), machine({ id: 'machine-2' })],
        projectItems: [projectItem(), projectItem({ machineId: 'machine-2', key: 'machine-2:/repo' })],
        sessions: {},
        applyOfficialThreads: apply,
        archiveOfficialMirrors: async () => {},
        listOfficialThreads: async (id) => {
            if (id === 'machine-1') await slow;
            return [];
        },
    });
    await Promise.resolve();
    const first = apply.mock.calls[0]?.[0];
    release();
    await work;
    expect(first).toBe('machine-2');
});

it('shares only simultaneous reads within one account generation', async () => {
    const listOfficialThreads = vi.fn(async () => []);
    const refresh = (generation: number) =>
        refreshOfficialThreadsForProjectList({
            generation,
            machines: [machine()],
            projectItems: [projectItem()],
            sessions: {},
            listOfficialThreads,
            applyOfficialThreads: vi.fn(),
            archiveOfficialMirrors: vi.fn(),
        });
    await Promise.all([refresh(1), refresh(1), refresh(2)]);
    expect(listOfficialThreads).toHaveBeenCalledTimes(2);
    await refresh(1);
    expect(listOfficialThreads).toHaveBeenCalledTimes(3);
});

it('requests available providers and rejects results from a different machine or unavailable provider', async () => {
    const device = machine();
    device.metadata!.cliAvailability!.codex = false;
    const entry = { id: 'one', title: 'one', cwd: '/repo', archived: false, machineId: device.id, updatedAt: 10 };
    const right = { ...entry, provider: 'claude' as const };
    const read = vi.fn(async () => [entry, right, { ...right, machineId: 'different' }]);
    const apply = vi.fn();
    await refreshOfficialThreadsForProjectList({
        machines: [device],
        projectItems: [projectItem()],
        sessions: {},
        listOfficialThreads: read,
        applyOfficialThreads: apply,
        archiveOfficialMirrors: vi.fn(),
    });
    expect(read).toHaveBeenCalledWith(device.id, expect.objectContaining({ providers: ['claude'] }));
    expect(apply).toHaveBeenCalledWith(device.id, [right]);
});

it.each([true, false])(
    'keeps a hidden thread out of overlapping discovery (read ends first: %s)',
    async (readFirst) => {
        const { ignoreOfficialThreadsFromWorkbench } = await import('./officialWorkbench');
        const device = machine();
        const old = { id: 'old', machineId: device.id, title: 'old', cwd: '/repo', archived: false, updatedAt: 10 };
        const fresh = { ...old, id: 'fresh' };
        let rows = [old];
        const apply = (_: string, next: typeof rows) => {
            rows = next;
        };
        let releaseRead!: () => void;
        const read = new Promise<void>((resolve) => {
            releaseRead = resolve;
        });
        const refresh = refreshOfficialThreadsForProjectList({
            machines: [device],
            projectItems: [projectItem()],
            sessions: {},
            listOfficialThreads: async () => {
                await read;
                return [old, fresh];
            },
            applyOfficialThreads: apply,
            archiveOfficialMirrors: vi.fn(),
        });
        let releaseHide!: () => void;
        const rpc = new Promise<void>((resolve) => {
            releaseHide = resolve;
        });
        const hide = ignoreOfficialThreadsFromWorkbench({
            machineId: device.id,
            officialIds: ['old'],
            getThreads: () => rows,
            applyThreads: apply,
            ignoreThread: () => rpc,
        });
        if (readFirst) {
            releaseRead();
            await refresh;
            releaseHide();
        } else {
            releaseHide();
            await hide;
            releaseRead();
        }
        await Promise.all([hide, refresh]);
        expect(rows).toEqual([fresh]);
    },
);
