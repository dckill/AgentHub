import type { Session } from './storageTypes';
import type { ProjectListViewItem, SessionRowData } from './storageProjection';

export function filterProjects(items: ProjectListViewItem[], query: string, waiting: boolean, pinned: string[]) {
    const term = query.trim().toLocaleLowerCase();
    if (!term && !waiting && !pinned.length) return items;
    const pins = new Set(pinned);
    const result: ProjectListViewItem[] = [];
    let heading: ProjectListViewItem | undefined;
    for (const item of items) {
        if (item.type === 'machine-separator') {
            heading = item;
            continue;
        }
        const { project } = item;
        const match = [project.displayName, project.path, project.machineName].some((value) =>
            value?.toLocaleLowerCase().includes(term),
        );
        const select = (rows: SessionRowData[]) =>
            rows
                .filter(
                    (row) => (!waiting || row.needsAnswer) && (match || row.name.toLocaleLowerCase().includes(term)),
                )
                .sort((left, right) => Number(pins.has(right.id)) - Number(pins.has(left.id)));
        const activeSessions = select(project.activeSessions);
        const inactiveSessions = select(project.inactiveSessions ?? []);
        const archivedSessions = select(project.archivedSessions);
        const officialCodexThreads = select(project.officialCodexThreads);
        if (
            (waiting || term) &&
            !activeSessions.length &&
            !inactiveSessions.length &&
            !archivedSessions.length &&
            !officialCodexThreads.length
        )
            continue;
        if (heading) {
            result.push(heading);
            heading = undefined;
        }
        result.push({
            type: 'project-group',
            project: { ...project, activeSessions, inactiveSessions, archivedSessions, officialCodexThreads },
        });
    }
    return result;
}

export function sessionFamily(sessions: Session[], current: Session) {
    const parentId = current.metadata?.parentSessionId;
    const family: Array<{ session: Session; relation: 'parent' | 'sibling' | 'child' }> = [];
    for (const session of sessions) {
        if (session.id === current.id) continue;
        if (session.id === parentId) family.push({ session, relation: 'parent' });
        else if (parentId && session.metadata?.parentSessionId === parentId)
            family.push({ session, relation: 'sibling' });
        else if (session.metadata?.parentSessionId === current.id) family.push({ session, relation: 'child' });
    }
    return family.map((row) => {
        const branch = row.relation === 'parent' ? current : row.session;
        return { ...row, forkPoint: branch.metadata?.forkedFromMessageId, sideChat: !!branch.metadata?.isSideChat };
    });
}

export function hasWorkspaceWriter(sessions: Session[], machineId: string, directory: string, excludeId?: string) {
    const normalize = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '');
    return sessions.some(
        (session) =>
            session.id !== excludeId &&
            session.active &&
            session.thinking &&
            session.metadata?.machineId === machineId &&
            !!session.metadata.path &&
            normalize(session.metadata.path) === normalize(directory),
    );
}
