import { expect, it } from 'vitest';
import { filterProjects, sessionFamily, hasWorkspaceWriter } from './sessionNavigation';

it('keeps matching projects with their machine, pins first and preserves the source order', () => {
    const rows = [
        { id: 'a', name: 'test' },
        { id: 'b', name: 'Test two', needsAnswer: true },
    ];
    const data: any[] = [
        { type: 'machine-separator', machineId: 'm' },
        {
            type: 'project-group',
            project: {
                displayName: 'Repo',
                path: '/r',
                activeSessions: rows,
                archivedSessions: [],
                officialCodexThreads: [],
            },
        },
    ];
    const result = filterProjects(data, 'test', false, ['b']);
    expect((result[1] as any).project.activeSessions.map((row: any) => row.id)).toEqual(['b', 'a']);
    expect((filterProjects(data, '', true, [])[1] as any).project.activeSessions).toEqual([rows[1]]);
    expect(filterProjects(data, 'missing', false, [])).toEqual([]);
    expect(rows[0].id).toBe('a');
});
it('separates siblings, children and concurrent workspace writers', () => {
    const sessions = ['p', 'a', 'b', 'c'].map((id, i) => ({
        id,
        active: true,
        thinking: id === 'b',
        metadata: { machineId: 'm', path: '/repo', parentSessionId: [undefined, 'p', 'p', 'a'][i] },
    })) as any[];
    const family = sessionFamily(sessions, sessions[1]);
    expect(family.map((row) => row.relation)).toEqual(['parent', 'sibling', 'child']);
    expect(hasWorkspaceWriter(sessions, 'm', '/repo/', 'a')).toBe(true);
    expect(hasWorkspaceWriter(sessions, 'other', '/repo', 'a')).toBe(false);
});

it('shows the branch point from the child on both sides of the relationship', () => {
    const parent = { id: 'p', metadata: {} } as any;
    const child = { id: 'c', metadata: { parentSessionId: 'p', forkedFromMessageId: 'm42', isSideChat: true } } as any;
    for (const current of [parent, child]) {
        expect(sessionFamily([parent, child], current)[0]).toMatchObject({ forkPoint: 'm42', sideChat: true });
    }
});

it('keeps inactive AgentHub history searchable even when no runner is online', () => {
    const entry = { name: 'Find me', id: 'history', active: false };
    const data: any = [
        {
            type: 'project-group',
            project: {
                displayName: 'Repo',
                path: '/r',
                activeSessions: [],
                archivedSessions: [],
                officialCodexThreads: [],
                inactiveSessions: [entry, { name: 'Others', id: 'unrelated' }],
            },
        },
    ];
    expect((filterProjects(data, 'find', false, [])[0] as any).project.inactiveSessions).toEqual([entry]);
    expect(filterProjects(data, '', true, [])).toEqual([]);
});
