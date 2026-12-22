import { describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/sessionUtils', () => ({
    getSessionName: (session: any) => session.metadata?.name ?? session.id,
    getSessionSubtitle: (session: any) => session.metadata?.path ?? '',
}));

import {
    buildOfficialCodexThreadRowData,
    buildProjectListViewData,
    buildSessionListViewData,
    buildSessionRowData,
    isSandboxEnabled,
} from './storageProjection';

function session(overrides: any) {
    return {
        id: overrides.id,
        active: false,
        activeAt: 0,
        createdAt: 1700000000000,
        presence: 'offline',
        thinking: false,
        draft: '',
        todos: [],
        metadata: {},
        ...overrides,
    } as any;
}

describe('storageProjection', () => {
    it('derives row state, draft, todos, and sandbox fields', () => {
        const row = buildSessionRowData(
            session({
                id: 's1',
                active: true,
                presence: 'online',
                updatedAt: 200,
                agentState: { requests: { r1: {} } },
                draft: 'hello',
                todos: [{ status: 'completed' }, { status: 'pending' }],
                metadata: {
                    machineId: 'm1',
                    path: '/repo',
                    homeDir: '/home/me',
                    flavor: 'codex',
                    sandbox: { enabled: true },
                },
            }),
        );

        expect(row).toMatchObject({
            id: 's1',
            state: 'permission_required',
            hasDraft: true,
            machineId: 'm1',
            path: '/repo',
            completedTodosCount: 1,
            totalTodosCount: 2,
        });
        expect(isSandboxEnabled(row as any)).toBe(false);
        expect(isSandboxEnabled({ enabled: true } as any)).toBe(false);
        expect(isSandboxEnabled({ sandbox: { enabled: true } } as any)).toBe(true);
    });

    it('marks active waiting sessions with newer completion activity as unviewed', () => {
        const row = buildSessionRowData(
            session({
                id: 's1',
                active: true,
                presence: 'online',
                updatedAt: 200,
            }),
            {
                lastViewedAt: 100,
                unviewedCompletionAt: 200,
            },
        );

        expect(row).toMatchObject({
            id: 's1',
            state: 'waiting',
            hasUnviewedCompletion: true,
        });
    });

    it('does not mark active waiting sessions as unviewed only because updatedAt changed', () => {
        const row = buildSessionRowData(
            session({
                id: 's1',
                active: true,
                presence: 'online',
                updatedAt: 300,
            }),
            {
                lastViewedAt: 200,
            },
        );

        expect(row.hasUnviewedCompletion).toBe(false);
    });

    it('does not mark viewed, busy, or archived sessions as unviewed completions', () => {
        expect(
            buildSessionRowData(
                session({
                    id: 'viewed',
                    active: true,
                    presence: 'online',
                    updatedAt: 200,
                }),
                {
                    lastViewedAt: 200,
                    unviewedCompletionAt: 150,
                },
            ).hasUnviewedCompletion,
        ).toBe(false);

        expect(
            buildSessionRowData(
                session({
                    id: 'busy',
                    active: true,
                    presence: 'online',
                    thinking: true,
                    updatedAt: 200,
                }),
                {
                    lastViewedAt: 100,
                    unviewedCompletionAt: 200,
                },
            ).hasUnviewedCompletion,
        ).toBe(false);

        expect(
            buildSessionRowData(
                session({
                    id: 'archived',
                    active: false,
                    presence: 'online',
                    updatedAt: 200,
                }),
                {
                    lastViewedAt: 100,
                    unviewedCompletionAt: 200,
                },
            ).hasUnviewedCompletion,
        ).toBe(false);
    });

    it('groups active and archived sessions for the session list', () => {
        const items = buildSessionListViewData(
            {
                active: session({ id: 'active', active: true, createdAt: 1700000002000 }),
                archived: session({ id: 'archived', active: false, createdAt: 1700000001000 }),
            } as any,
            false,
        );

        expect(items[0]).toMatchObject({ type: 'active-sessions', sessions: [{ id: 'active' }] });
        expect(items).toContainEqual({ type: 'archive-toggle', hidden: false });
        expect(items.some((item) => item.type === 'session' && item.session.id === 'archived')).toBe(true);
    });

    it('keeps side chats out of the top-level session and project lists', () => {
        const sessions = {
            parent: session({ id: 'parent', active: true, metadata: { machineId: 'm1', path: '/repo' } }),
            side: session({
                id: 'side',
                active: true,
                metadata: { machineId: 'm1', path: '/repo', parentSessionId: 'parent', isSideChat: true },
            }),
        } as any;

        const sessionItems = buildSessionListViewData(sessions, false);
        expect(JSON.stringify(sessionItems)).toContain('parent');
        expect(JSON.stringify(sessionItems)).not.toContain('side');

        const projectItems = buildProjectListViewData(
            sessions,
            { m1: { metadata: { displayName: 'Laptop' } } } as any,
            {},
            () => null,
            false,
        );
        expect(JSON.stringify(projectItems)).toContain('parent');
        expect(JSON.stringify(projectItems)).not.toContain('side');
    });

    it('hides archived sessions when requested', () => {
        const items = buildSessionListViewData(
            {
                active: session({ id: 'active', active: true }),
                archived: session({ id: 'archived', active: false }),
            } as any,
            true,
        );

        expect(items).toEqual([{ type: 'active-sessions', sessions: [expect.objectContaining({ id: 'active' })] }]);
    });

    it('builds project groups with custom labels, git status, and worktree metadata', () => {
        const sessions = {
            s1: session({
                id: 's1',
                active: true,
                createdAt: 200,
                metadata: { machineId: 'm1', path: '/home/me/repo/.dev/worktree/feature-a', homeDir: '/home/me' },
            }),
            s2: session({
                id: 's2',
                active: false,
                createdAt: 100,
                metadata: { machineId: 'm1', path: '/home/me/repo/.dev/worktree/feature-a', homeDir: '/home/me' },
            }),
        } as any;

        const items = buildProjectListViewData(
            sessions,
            { m1: { metadata: { displayName: 'Laptop' } } } as any,
            { 'm1:/home/me/repo/.dev/worktree/feature-a': { name: 'Feature A', icon: 'icon:terminal' } },
            () => ({ branch: 'main', unstagedLinesAdded: 3, unstagedLinesRemoved: 2 }) as any,
            false,
        );

        expect(items).toEqual([
            {
                type: 'machine-separator',
                machineId: 'm1',
                machineName: 'Laptop',
            },
            {
                type: 'project-group',
                project: expect.objectContaining({
                    key: 'm1:/home/me/repo/.dev/worktree/feature-a',
                    displayName: 'Feature A',
                    icon: 'icon:terminal',
                    displayPath: '~/repo/.dev/worktree/feature-a',
                    machineName: 'Laptop',
                    branch: 'main',
                    isWorktree: true,
                    worktreeName: 'feature-a',
                    linesAdded: 3,
                    linesRemoved: 2,
                }),
            },
        ]);
    });

    it('groups sessions under the same project when paths differ only by separators', () => {
        const sessions = {
            s1: session({
                id: 's1',
                active: true,
                createdAt: 200,
                metadata: { machineId: 'm1', path: '/home/me/repo/', homeDir: '/home/me', flavor: 'codex' },
            }),
            s2: session({
                id: 's2',
                active: true,
                createdAt: 100,
                metadata: { machineId: 'm1', path: '/home/me//repo', homeDir: '/home/me', flavor: 'claude' },
            }),
        } as any;

        const items = buildProjectListViewData(
            sessions,
            { m1: { metadata: { displayName: 'Laptop' } } } as any,
            {},
            () => null,
            false,
        );

        const projectItems = items.filter((item) => item.type === 'project-group');
        expect(projectItems).toHaveLength(1);
        expect(projectItems[0]).toMatchObject({
            type: 'project-group',
            project: {
                key: 'm1:/home/me/repo',
                activeSessions: [
                    expect.objectContaining({ id: 's1', flavor: 'codex' }),
                    expect.objectContaining({ id: 's2', flavor: 'claude' }),
                ],
            },
        });
    });

    it('hides archived project groups that have no active sessions', () => {
        const sessions = {
            s1: session({
                id: 's1',
                active: false,
                createdAt: 200,
                metadata: { machineId: 'm1', path: '/home/me/repo', homeDir: '/home/me' },
            }),
        } as any;

        const items = buildProjectListViewData(
            sessions,
            { m1: { metadata: { displayName: 'Laptop' } } } as any,
            { 'm1:/home/me/repo': { archived: true } },
            () => null,
            false,
        );

        expect(items).toEqual([]);
    });

    it('does not revive a hidden project only because official threads still exist', () => {
        const items = buildProjectListViewData(
            {} as any,
            { m1: { metadata: { displayName: 'Laptop', homeDir: '/home/me' } } } as any,
            { 'm1:/home/me/repo': { archived: true } },
            () => null,
            false,
            [
                {
                    id: 'thread-1',
                    machineId: 'm1',
                    cwd: '/home/me/repo',
                    title: 'Official thread',
                    updatedAt: 123,
                    archived: false,
                    gitBranch: 'main',
                },
            ],
        );

        expect(items).toEqual([]);
    });

    it('keeps hidden projects out of the workbench when a session reconnects', () => {
        const items = buildProjectListViewData(
            {
                active: session({
                    id: 'active',
                    active: true,
                    createdAt: 200,
                    metadata: { machineId: 'm1', path: '/home/me/repo', homeDir: '/home/me' },
                }),
            } as any,
            { m1: { metadata: { displayName: 'Laptop', homeDir: '/home/me' } } } as any,
            { 'm1:/home/me/repo': { archived: true } },
            () => null,
            false,
        );

        expect(items).toEqual([]);
    });

    it('does not let archived AgentHub Codex mirrors hide active official threads', () => {
        const items = buildProjectListViewData(
            {
                staleMirror: session({
                    id: 'staleMirror',
                    active: false,
                    createdAt: 100,
                    metadata: {
                        machineId: 'm1',
                        path: '/home/me/repo',
                        homeDir: '/home/me',
                        flavor: 'codex',
                        codexThreadId: 'thread-1',
                        lifecycleState: 'archived',
                        archivedBy: 'user',
                    },
                }),
            } as any,
            { m1: { metadata: { displayName: 'Laptop', homeDir: '/home/me' } } } as any,
            {},
            () => null,
            false,
            [
                {
                    id: 'thread-1',
                    machineId: 'm1',
                    cwd: '/home/me/repo',
                    title: 'Official thread',
                    updatedAt: 123,
                    archived: false,
                    gitBranch: 'main',
                },
            ],
        );

        expect(items).toEqual([
            {
                type: 'machine-separator',
                machineId: 'm1',
                machineName: 'Laptop',
            },
            {
                type: 'project-group',
                project: expect.objectContaining({
                    activeSessions: [],
                    archivedSessions: [expect.objectContaining({ id: 'staleMirror' })],
                    officialCodexThreads: [expect.objectContaining({ codexThreadId: 'thread-1' })],
                }),
            },
        ]);
    });

    it('never lists archived official threads even if a daemon returns them', () => {
        const items = buildProjectListViewData(
            {} as any,
            { m1: { metadata: { displayName: 'Laptop', homeDir: '/home/me' } } } as any,
            {},
            () => null,
            false,
            [
                {
                    id: 'thread-archived',
                    machineId: 'm1',
                    cwd: '/home/me/repo',
                    title: 'Archived official thread',
                    updatedAt: 123,
                    archived: true,
                    gitBranch: 'main',
                },
            ],
        );

        expect(items).toEqual([]);
    });

    it('builds official codex thread rows', () => {
        const row = buildOfficialCodexThreadRowData(
            {
                id: 'thread-1',
                machineId: 'm1',
                cwd: '/home/me/repo',
                title: 'Official thread',
                updatedAt: 200,
                archived: false,
            },
            '/home/me',
        );

        expect(row).toMatchObject({
            source: 'official-codex',
            codexThreadId: 'thread-1',
            subtitle: '~/repo',
            flavor: 'codex',
        });
    });

    it('builds official claude session rows', () => {
        const row = buildOfficialCodexThreadRowData(
            {
                id: '93a9705e-bc6a-406d-8dce-8acc014dedbd',
                machineId: 'm1',
                cwd: '/home/me/repo',
                title: 'Official Claude session',
                updatedAt: 200,
                archived: false,
                provider: 'claude',
            },
            '/home/me',
        );

        expect(row).toMatchObject({
            source: 'official-claude',
            claudeSessionId: '93a9705e-bc6a-406d-8dce-8acc014dedbd',
            codexThreadId: null,
            subtitle: '~/repo',
            flavor: 'claude',
        });
    });

    it('does not create default project groups from official codex threads alone', () => {
        const items = buildProjectListViewData(
            {} as any,
            { m1: { metadata: { displayName: 'Laptop', homeDir: '/home/me' } } } as any,
            {},
            () => null,
            false,
            [
                {
                    id: 'thread-1',
                    machineId: 'm1',
                    cwd: '/home/me/repo',
                    title: 'Official thread',
                    updatedAt: 123,
                    archived: false,
                    gitBranch: 'main',
                },
            ],
        );

        expect(items).toEqual([]);
    });

    it('keeps scoped official candidates separate from active session rows', () => {
        const items = buildProjectListViewData(
            {
                s1: session({
                    id: 's1',
                    active: true,
                    createdAt: 200,
                    metadata: { machineId: 'm1', path: '/repo/app', homeDir: '/home/me' },
                }),
            } as any,
            { m1: { metadata: { displayName: 'Laptop', homeDir: '/home/me' } } } as any,
            {},
            () => null,
            false,
            [
                {
                    id: 'codex-current',
                    machineId: 'm1',
                    cwd: '/repo/app',
                    title: 'Current Codex thread',
                    updatedAt: 123,
                    archived: false,
                    gitBranch: 'main',
                    provider: 'codex',
                },
                {
                    id: 'claude-test',
                    machineId: 'm1',
                    cwd: '/tmp/test',
                    title: 'Test Claude session',
                    updatedAt: 124,
                    archived: false,
                    gitBranch: 'main',
                    provider: 'claude',
                },
                {
                    id: 'claude-child',
                    machineId: 'm1',
                    cwd: '/repo/app/packages/mobile',
                    title: 'Child directory Claude session',
                    updatedAt: 125,
                    archived: false,
                    gitBranch: 'main',
                    provider: 'claude',
                },
            ],
        );

        const projectItems = items.filter((item) => item.type === 'project-group');
        expect(projectItems).toHaveLength(1);
        expect(projectItems[0]).toMatchObject({
            type: 'project-group',
            project: {
                path: '/repo/app',
                activeSessions: [expect.objectContaining({ id: 's1', source: 'agenthub' })],
                officialCodexThreads: [
                    expect.objectContaining({ codexThreadId: 'codex-current', source: 'official-codex' }),
                ],
            },
        });
        expect(
            projectItems[0].project.officialCodexThreads.some((thread) => thread.codexThreadId === 'claude-child'),
        ).toBe(false);
        expect(projectItems.some((item) => item.project.path === '/tmp/test')).toBe(false);
    });

    it('keeps all official candidates per project ordered by recency', () => {
        const officialThreads = Array.from({ length: 7 }, (_, index) => ({
            id: `thread-${index + 1}`,
            machineId: 'm1',
            cwd: '/repo/app',
            title: `Official thread ${index + 1}`,
            updatedAt: index + 1,
            archived: false,
            gitBranch: 'main',
            provider: 'codex' as const,
        }));

        const items = buildProjectListViewData(
            {
                s1: session({
                    id: 's1',
                    active: true,
                    createdAt: 200,
                    metadata: { machineId: 'm1', path: '/repo/app', homeDir: '/home/me' },
                }),
            } as any,
            { m1: { metadata: { displayName: 'Laptop', homeDir: '/home/me' } } } as any,
            {},
            () => null,
            false,
            officialThreads,
        );

        const projectItems = items.filter((item) => item.type === 'project-group');
        expect(projectItems).toHaveLength(1);
        expect(projectItems[0].project.officialCodexThreads.map((thread) => thread.codexThreadId)).toEqual([
            'thread-7',
            'thread-6',
            'thread-5',
            'thread-4',
            'thread-3',
            'thread-2',
            'thread-1',
        ]);
    });

    it('groups projects by machine instead of interleaving machines by project recency', () => {
        const items = buildProjectListViewData(
            {
                m1Old: session({
                    id: 'm1Old',
                    active: true,
                    createdAt: 100,
                    metadata: { machineId: 'm1', path: '/repo/old' },
                }),
                m2New: session({
                    id: 'm2New',
                    active: true,
                    createdAt: 300,
                    metadata: { machineId: 'm2', path: '/repo/new' },
                }),
                m1Mid: session({
                    id: 'm1Mid',
                    active: true,
                    createdAt: 200,
                    metadata: { machineId: 'm1', path: '/repo/mid' },
                }),
            } as any,
            {
                m1: { metadata: { displayName: 'Laptop' } },
                m2: { metadata: { displayName: 'Server' } },
            } as any,
            {},
            () => null,
            false,
        );

        expect(items.map((item) => (item.type === 'machine-separator' ? item.machineName : item.project.key))).toEqual([
            'Server',
            'm2:/repo/new',
            'Laptop',
            'm1:/repo/mid',
            'm1:/repo/old',
        ]);
    });
});

it('distinguishes an unanswered question from a generic approval only while online', () => {
    const row = session({
        id: 'q',
        active: true,
        presence: 'online',
        thinking: true,
        agentState: { requests: { q: { tool: 'AskUserQuestion' } } },
    });
    expect(buildSessionRowData(row).needsAnswer).toBe(true);
    expect(buildSessionRowData({ ...row, presence: 1 }).needsAnswer).toBeFalsy();
    expect(buildSessionRowData({ ...row, agentState: null }).needsAnswer).toBeFalsy();
});

it('keeps official Codex previews in takeover even before discovery and promotes only a claimed thread', () => {
    const meta = { machineId: 'm', path: '/repo', codexThreadId: 'thread', flavor: 'codex' };
    const mirror = session({
        id: 'mirror',
        active: true,
        metadata: { ...meta, officialMirror: { provider: 'codex', id: 'thread' } },
    });
    expect(buildSessionListViewData({ mirror }, true)).toEqual([]);
    const projects = buildProjectListViewData({ mirror }, {}, {}, () => null, false);
    const item = projects.find((x) => x.type === 'project-group');
    expect(item?.project.activeSessions).toEqual([]);
    expect(item?.project.officialCodexThreads).toMatchObject([{ source: 'official-codex', codexThreadId: 'thread' }]);
    const owned = session({ id: 'owned', active: true, metadata: meta });
    expect(buildSessionListViewData({ owned }, true)).toHaveLength(1);
    const claimed = buildProjectListViewData({ mirror, owned }, {}, {}, () => null, false);
    expect(claimed.find((x) => x.type === 'project-group')?.project.officialCodexThreads).toEqual([]);
});

it('counts each desktop identity once and prefers its latest activity, including across paths', () => {
    const project = session({ id: 'hub', active: true, metadata: { machineId: 'm', path: '/repo' } });
    const owned = session({
        id: 'owned',
        active: true,
        metadata: { machineId: 'm', path: '/old', claudeSessionId: 'same' },
    });
    const row = { id: 'same', machineId: 'm', cwd: '/repo', title: 'old', archived: false, createdAt: 1, updatedAt: 5 };
    const result = buildProjectListViewData({ project, owned }, {}, {}, () => null, false, [
        { ...row, provider: 'claude' },
        row,
        { ...row, title: 'new', updatedAt: 30 },
        { ...row, id: 'different', title: 'other', createdAt: 10, updatedAt: 11 },
        { ...row, id: 'different', provider: 'claude', title: 'Claude', updatedAt: 9 },
    ]);
    const target = result.find((item) => item.type === 'project-group' && item.project.path === '/repo');
    expect(target?.type === 'project-group' && target.project.officialCodexThreads.map((t) => t.name)).toEqual([
        'new',
        'other',
        'Claude',
    ]);
});

it('keeps active projects and sessions first even if desktop history changes on another project or machine', () => {
    const make = (id: string, path: string, createdAt: number, active = true, machineId = 'm') =>
        session({ id, active, createdAt, metadata: { machineId, path } });
    const sessions = {
        archived: make('archived', '/inactive', 50, false),
        other: make('other', '/elsewhere', 70, false, 'laptop'),
        old: make('old', '/current', 10),
        secondary: make('secondary', '/another', 15),
        recent: make('recent', '/current', 20),
    };
    const candidate = {
        id: 'thread',
        machineId: 'm',
        cwd: '/another',
        title: 'Desktop',
        updatedAt: 200,
        archived: false,
    };
    const items = buildProjectListViewData(sessions, {}, {}, () => null, false, [
        candidate,
        { ...candidate, machineId: 'laptop', cwd: '/elsewhere', updatedAt: 300 },
    ]);
    const projects = items.flatMap((item) => (item.type === 'project-group' ? [item.project] : []));
    expect(projects.map((p) => p.path)).toEqual(['/current', '/another', '/inactive', '/elsewhere']);
    expect(projects[0].activeSessions.map((s) => s.id)).toEqual(['recent', 'old']);
});

it('only treats explicitly pending Claude mirrors as previews and reuses their ID', () => {
    const metadata = {
        machineId: 'pc',
        path: '/repo',
        claudeSessionId: 'native',
        officialMirror: { provider: 'claude', id: 'native' },
    };
    const build = (pending?: boolean) =>
        buildProjectListViewData(
            {
                hub: session({
                    id: 'hub',
                    active: true,
                    metadata: { ...metadata, officialMirror: { ...metadata.officialMirror, pending } },
                }),
            },
            {},
            {},
            () => null,
            false,
        ).find((x) => x.type === 'project-group')?.project;
    expect(build(true)?.activeSessions).toEqual([]);
    expect(build(true)?.officialCodexThreads).toMatchObject([{ source: 'official-claude', previewSessionId: 'hub' }]);
    expect(build()?.activeSessions.map((s) => s.id)).toEqual(['hub']);
});

describe('AgentHub history survives runner shutdown', () => {
    const machine = { machineId: 'pc', path: '/repo', flavor: 'codex' };
    function project(hide = false) {
        const items = buildProjectListViewData(
            {
                live: session({ id: 'live', active: true, metadata: machine }),
                idle: session({ id: 'idle', metadata: { ...machine, codexThreadId: 'native' } }),
                ended: session({
                    id: 'ended',
                    metadata: {
                        ...machine,
                        lifecycleState: 'archived',
                        archivedBy: 'cli',
                        archiveReason: 'Session ended',
                    },
                }),
                claude: session({
                    id: 'claude',
                    metadata: {
                        ...machine,
                        flavor: 'claude',
                        lifecycleState: 'archived',
                        archivedBy: 'cli',
                        archiveReason: 'SIGTERM',
                    },
                }),
                manual: session({
                    id: 'manual',
                    metadata: { ...machine, lifecycleState: 'archived', archivedBy: 'user' },
                }),
                mirror: session({
                    id: 'mirror',
                    metadata: {
                        ...machine,
                        codexThreadId: 'pending',
                        officialMirror: { provider: 'codex', id: 'pending' },
                    },
                }),
                child: session({ id: 'child', metadata: { ...machine, isSideChat: true } }),
            },
            {},
            {},
            () => null,
            hide,
            [
                {
                    id: 'native',
                    machineId: 'pc',
                    cwd: '/repo',
                    title: 'local',
                    createdAt: 1,
                    updatedAt: 1,
                    archived: false,
                },
            ],
        );
        return items.find((item) => item.type === 'project-group')!.project;
    }

    it('keeps both agent histories outside the active runner actions and the desktop list', () => {
        const data = project();
        expect(data.activeSessions.map((row) => row.id)).toEqual(['live']);
        expect(data.inactiveSessions?.map((row) => row.id)).toEqual(['idle', 'ended', 'claude']);
        expect(data.inactiveSessions?.every((row) => !row.active && row.state === 'disconnected')).toBe(true);
        expect(data.archivedSessions.map((row) => row.id)).toEqual(['manual', 'mirror']);
        expect(data.officialCodexThreads).toEqual([]);
    });

    it('honours an explicit hide-inactive preference', () => {
        expect(project(true).inactiveSessions).toEqual([]);
    });
});
