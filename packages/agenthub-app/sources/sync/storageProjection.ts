import { desktopTitle } from '@/utils/desktopTitle';
import { Session, Machine, GitStatus } from './storageTypes';
import { getSessionName, getSessionSubtitle, type SessionState } from '@/utils/sessionUtils';
import { getDefaultProjectIcon, buildProjectKey, normalizeProjectPath } from '@/utils/projectIcons';
import type { OfficialCodexThread } from './officialThreads';
import { isPathInProjectScope } from './sessionWorkbench';
import { isPendingDesktopMirror, isTopLevelSession } from './sideChatSessions';

export function resolveSessionOnlineState(session: { active: boolean; activeAt: number }): 'online' | number {
    return session.active ? 'online' : session.activeAt;
}

export function isSessionActive(session: { active: boolean; activeAt: number }): boolean {
    return session.active;
}

export function isSandboxEnabled(metadata: Session['metadata'] | null | undefined): boolean {
    const sandbox = metadata?.sandbox;
    return !!sandbox && typeof sandbox === 'object' && (sandbox as { enabled?: unknown }).enabled === true;
}

export interface SessionRowData {
    runnerEpoch?: number;
    id: string;
    name: string;
    subtitle: string;
    flavor: string | null;
    state: SessionState;
    activeAt?: number;
    createdAt?: number;
    hasDraft: boolean;
    needsAnswer?: boolean;
    active: boolean;
    machineId: string | null;
    path: string | null;
    homeDir: string | null;
    completedTodosCount: number;
    totalTodosCount: number;
    hasUnviewedCompletion: boolean;
    source?: 'agenthub' | 'official-codex' | 'official-claude';
    codexThreadId?: string | null;
    claudeSessionId?: string | null;
    previewSessionId?: string;
    desktopPreview?: 1;
    officialSourceLabel?: 'codex' | 'claude';
}

export interface SessionRowViewState {
    lastViewedAt?: number;
    unviewedCompletionAt?: number;
}

export interface SessionRowViewStateMap {
    sessionLastViewedAt?: Record<string, number>;
    sessionUnviewedCompletionAt?: Record<string, number>;
}

export type SessionListViewItem =
    | { type: 'header'; title: string }
    | { type: 'active-sessions'; sessions: SessionRowData[] }
    | { type: 'archive-toggle'; hidden: boolean }
    | { type: 'project-group'; displayPath: string; machine: Machine }
    | { type: 'session'; session: SessionRowData };

export type SessionListItem = string | Session;

export interface ProjectGroupData {
    key: string;
    icon: string;
    displayName: string;
    path: string;
    displayPath: string;
    machineId: string;
    machineName: string;
    branch: string | null;
    isWorktree: boolean;
    worktreeName: string | null;
    linesAdded: number;
    linesRemoved: number;
    archived: boolean;
    activeSessions: SessionRowData[];
    /** Retained AgentHub conversations with no current runner. Never include in bulk stop. */
    inactiveSessions?: SessionRowData[];
    archivedSessions: SessionRowData[];
    officialCodexThreads: SessionRowData[];
}

export type ProjectListViewItem =
    | { type: 'machine-separator'; machineName: string; machineId: string }
    | { type: 'project-group'; project: ProjectGroupData };

export function buildSessionRowData(session: Session, viewState: SessionRowViewState = {}): SessionRowData {
    const isOnline = session.active && session.presence === 'online';
    const hasPermissions = !!(session.agentState?.requests && Object.keys(session.agentState.requests).length > 0);

    let state: SessionState;
    if (!isOnline) {
        state = 'disconnected';
    } else if (hasPermissions) {
        state = 'permission_required';
    } else if (session.thinking) {
        state = 'thinking';
    } else {
        state = 'waiting';
    }

    const lastViewedAt = viewState.lastViewedAt ?? 0;
    const hasUnviewedCompletion =
        session.active && state === 'waiting' && (viewState.unviewedCompletionAt ?? 0) > lastViewedAt;

    return {
        id: session.id,
        runnerEpoch: session.runnerEpoch,
        name: getSessionName(session),
        subtitle: getSessionSubtitle(session),
        flavor: session.metadata?.flavor ?? null,
        state,
        ...(!session.active && { activeAt: session.activeAt, createdAt: session.createdAt }),
        hasDraft: !!session.draft,
        needsAnswer:
            isOnline &&
            Object.values(session.agentState?.requests ?? {}).some((request) => request.tool === 'AskUserQuestion'),
        active: session.active,
        machineId: session.metadata?.machineId ?? null,
        path: session.metadata?.path ?? null,
        homeDir: session.metadata?.homeDir ?? null,
        completedTodosCount: session.todos?.filter((todo) => todo.status === 'completed').length ?? 0,
        totalTodosCount: session.todos?.length ?? 0,
        hasUnviewedCompletion,
        source: 'agenthub',
        codexThreadId: session.metadata?.codexThreadId ?? null,
    };
}

function getSessionRowViewState(sessionId: string, viewStateMap?: SessionRowViewStateMap): SessionRowViewState {
    return {
        lastViewedAt: viewStateMap?.sessionLastViewedAt?.[sessionId],
        unviewedCompletionAt: viewStateMap?.sessionUnviewedCompletionAt?.[sessionId],
    };
}

export function buildOfficialCodexThreadRowData(thread: OfficialCodexThread, homeDir?: string | null): SessionRowData {
    const provider = thread.provider ?? 'codex';
    return {
        id: `official-${provider}:${thread.machineId}:${thread.id}`,
        name: desktopTitle(thread.title, thread.cwd) || desktopTitle(thread.preview, thread.cwd) || thread.title,
        subtitle: homeDir && thread.cwd.startsWith(homeDir) ? `~${thread.cwd.slice(homeDir.length)}` : thread.cwd,
        flavor: provider,
        state: 'waiting',
        activeAt: thread.updatedAt,
        createdAt: thread.createdAt ?? thread.updatedAt,
        hasDraft: false,
        active: true,
        machineId: thread.machineId,
        path: thread.cwd,
        homeDir: homeDir ?? null,
        completedTodosCount: 0,
        totalTodosCount: 0,
        hasUnviewedCompletion: false,
        source: provider === 'claude' ? 'official-claude' : 'official-codex',
        codexThreadId: provider === 'codex' ? thread.id : null,
        claudeSessionId: provider === 'claude' ? thread.id : null,
        officialSourceLabel: provider,
        desktopPreview: thread.desktopPreview,
    };
}

export function buildSessionListViewData(
    sessions: Record<string, Session>,
    hideInactiveSessions: boolean = false,
    viewStateMap?: SessionRowViewStateMap,
): SessionListViewItem[] {
    const activeSessions: Session[] = [];
    const inactiveSessions: Session[] = [];

    Object.values(sessions).forEach((session) => {
        if (!isTopLevelSession(session)) return;
        if (isSessionActive(session)) {
            activeSessions.push(session);
        } else if (!hideInactiveSessions) {
            inactiveSessions.push(session);
        }
    });

    activeSessions.sort((a, b) => b.createdAt - a.createdAt);
    inactiveSessions.sort((a, b) => b.createdAt - a.createdAt);

    const listData: SessionListViewItem[] = [];

    if (activeSessions.length > 0) {
        listData.push({
            type: 'active-sessions',
            sessions: activeSessions.map((session) =>
                buildSessionRowData(session, getSessionRowViewState(session.id, viewStateMap)),
            ),
        });
    }

    if (inactiveSessions.length > 0) {
        listData.push({ type: 'archive-toggle', hidden: hideInactiveSessions });
    }

    if (hideInactiveSessions) {
        return listData;
    }

    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const yesterday = new Date(today);
    yesterday.setDate(yesterday.getDate() - 1);

    let currentDateString = '';
    let currentDateGroup: Session[] = [];

    const flushCurrentGroup = () => {
        if (currentDateGroup.length === 0 || !currentDateString) {
            return;
        }

        const groupDate = new Date(currentDateString);
        const sessionDateOnly = new Date(groupDate.getFullYear(), groupDate.getMonth(), groupDate.getDate());

        let headerTitle: string;
        if (sessionDateOnly.getTime() === today.getTime()) {
            headerTitle = 'Today';
        } else if (sessionDateOnly.getTime() === yesterday.getTime()) {
            headerTitle = 'Yesterday';
        } else {
            const diffTime = today.getTime() - sessionDateOnly.getTime();
            const diffDays = Math.floor(diffTime / (1000 * 60 * 60 * 24));
            headerTitle = `${diffDays} days ago`;
        }

        listData.push({ type: 'header', title: headerTitle });
        currentDateGroup.forEach((session) => {
            listData.push({
                type: 'session',
                session: buildSessionRowData(session, getSessionRowViewState(session.id, viewStateMap)),
            });
        });
    };

    for (const session of inactiveSessions) {
        const sessionDate = new Date(session.createdAt);
        const dateString = sessionDate.toDateString();

        if (dateString !== currentDateString) {
            flushCurrentGroup();
            currentDateString = dateString;
            currentDateGroup = [session];
        } else {
            currentDateGroup.push(session);
        }
    }

    flushCurrentGroup();
    return listData;
}

// Server activity follows heartbeats. Runner shutdown also sets lifecycleState to
// archived, so neither value by itself records a user's decision to hide history.
function belongsInArchive(session: Session): boolean {
    if (session.active) return false;
    const meta = session.metadata;
    if (isPendingDesktopMirror(session)) return true;
    if (meta?.lifecycleState !== 'archived') return false;
    return (
        meta.archivedBy === 'user' ||
        meta.archiveReason === 'User terminated' ||
        meta.archiveReason === 'Archive requested remotely'
    );
}

export function buildProjectListViewData(
    sessions: Record<string, Session>,
    machines: Record<string, Machine>,
    projectCustomizations: Record<string, { name?: string; icon?: string; archived?: boolean }>,
    getSessionProjectGitStatus: (sessionId: string) => GitStatus | null,
    hideInactiveSessions: boolean,
    officialCodexThreads: OfficialCodexThread[] = [],
    viewStateMap?: SessionRowViewStateMap,
): ProjectListViewItem[] {
    type SessionGroup = {
        machineId: string;
        path: string;
        sessions: Session[];
        officialCodexThreads: OfficialCodexThread[];
    };
    type ProjectGroupListEntry = { project: ProjectGroupData; latestAt: number };
    const groupMap = new Map<string, SessionGroup>();

    const findBestGroupForOfficialThread = (machineId: string, cwd: string): SessionGroup | null => {
        let bestGroup: SessionGroup | null = null;
        for (const group of groupMap.values()) {
            if (group.machineId !== machineId) {
                continue;
            }
            if (!isPathInProjectScope(cwd, group.path)) {
                continue;
            }
            if (!bestGroup || group.path.length > bestGroup.path.length) {
                bestGroup = group;
            }
        }
        return bestGroup;
    };

    const findBestCustomizedProjectPath = (machineId: string, cwd: string): string | null => {
        let bestPath: string | null = null;
        for (const key of Object.keys(projectCustomizations)) {
            const separatorIndex = key.indexOf(':');
            if (separatorIndex <= 0) {
                continue;
            }
            const customMachineId = key.slice(0, separatorIndex);
            if (customMachineId !== machineId) {
                continue;
            }
            const customPath = normalizeProjectPath(key.slice(separatorIndex + 1));
            if (!isPathInProjectScope(cwd, customPath)) {
                continue;
            }
            if (!bestPath || customPath.length > bestPath.length) {
                bestPath = customPath;
            }
        }
        return bestPath;
    };

    const threadKey = (machine: string, provider: 'codex' | 'claude', id: string) =>
        JSON.stringify([machine, provider, id]);
    const candidates = new Map<string, OfficialCodexThread>();
    const previewIds = new Map<string, string>();
    for (const thread of officialCodexThreads) {
        const key = threadKey(thread.machineId, thread.provider ?? 'codex', thread.id);
        const previous = candidates.get(key);
        if (!previous || previous.updatedAt < thread.updatedAt) candidates.set(key, thread);
    }
    const owned = new Set<string>();
    for (const session of Object.values(sessions)) {
        const preview = session.active && isPendingDesktopMirror(session);
        if (!preview && !isTopLevelSession(session)) continue;
        if (hideInactiveSessions && !session.active) continue;

        const machineId = session.metadata?.machineId;
        const path = session.metadata?.path;
        if (!machineId || !path) continue;

        const normalizedPath = normalizeProjectPath(path);
        const key = buildProjectKey(machineId, normalizedPath);
        let group = groupMap.get(key);
        if (!group) {
            group = { machineId, path: normalizedPath, sessions: [], officialCodexThreads: [] };
            groupMap.set(key, group);
        }
        const mirror = session.metadata?.officialMirror;
        if (preview && mirror) {
            const nativeKey = threadKey(machineId, mirror.provider, mirror.id);
            previewIds.set(nativeKey, session.id);
            if (!candidates.has(nativeKey))
                candidates.set(nativeKey, {
                    id: mirror.id,
                    machineId,
                    cwd: path,
                    provider: mirror.provider,
                    title: getSessionName(session),
                    updatedAt: session.updatedAt ?? session.createdAt,
                    createdAt: session.createdAt,
                    archived: false,
                });
            continue;
        }
        if (!belongsInArchive(session)) {
            const { claudeSessionId, codexThreadId } = session.metadata!;
            if (claudeSessionId) owned.add(threadKey(machineId, 'claude', claudeSessionId));
            if (codexThreadId) owned.add(threadKey(machineId, 'codex', codexThreadId));
        }
        group.sessions.push(session);
    }

    for (const [identity, thread] of candidates) {
        if (owned.has(identity)) continue;
        if (thread.archived) continue;

        const normalizedPath = normalizeProjectPath(thread.cwd);
        let group = findBestGroupForOfficialThread(thread.machineId, normalizedPath);
        if (!group) {
            const customizedProjectPath = findBestCustomizedProjectPath(thread.machineId, normalizedPath);
            if (!customizedProjectPath) {
                continue;
            }

            const key = buildProjectKey(thread.machineId, customizedProjectPath);
            group = {
                machineId: thread.machineId,
                path: customizedProjectPath,
                sessions: [],
                officialCodexThreads: [],
            };
            groupMap.set(key, group);
        }

        group.officialCodexThreads.push(thread);
    }

    const listData: ProjectListViewItem[] = [];
    const projectsByMachine = new Map<string, ProjectGroupListEntry[]>();

    for (const group of groupMap.values()) {
        const machine = machines[group.machineId];
        const machineName = machine?.metadata?.displayName || machine?.metadata?.host || group.machineId;

        const key = buildProjectKey(group.machineId, group.path);
        const custom = projectCustomizations[key];
        const pathParts = group.path.split(/[\\/]/).filter(Boolean);
        const folderName = pathParts[pathParts.length - 1] || group.path;
        const displayName = custom?.name || folderName;
        const icon = custom?.icon || getDefaultProjectIcon(group.path);
        const homeDir = group.sessions[0]?.metadata?.homeDir ?? machine?.metadata?.homeDir;
        const displayPath = homeDir
            ? group.path.startsWith(homeDir)
                ? '~' + group.path.slice(homeDir.length)
                : group.path
            : group.path;

        const activeSessions: SessionRowData[] = [];
        const inactiveSessions: SessionRowData[] = [];
        const archivedSessions: SessionRowData[] = [];
        const officialThreadRows: SessionRowData[] = [];
        // Active rows omit timestamps. Order the source sessions before splitting them into rows.
        group.sessions.sort((left, right) => right.createdAt - left.createdAt);
        for (const session of group.sessions) {
            const rowData = buildSessionRowData(session, getSessionRowViewState(session.id, viewStateMap));
            if (session.active) {
                activeSessions.push(rowData);
            } else if (belongsInArchive(session)) {
                archivedSessions.push(rowData);
            } else {
                inactiveSessions.push(rowData);
            }
        }
        for (const thread of group.officialCodexThreads) {
            const row = buildOfficialCodexThreadRowData(thread, machine?.metadata?.homeDir ?? null);
            const previewId = previewIds.get(threadKey(thread.machineId, thread.provider ?? 'codex', thread.id));
            if (previewId) row.previewSessionId = previewId;
            officialThreadRows.push(row);
        }

        officialThreadRows.sort((a, b) => (b.activeAt ?? 0) - (a.activeAt ?? 0));

        if (custom?.archived) {
            continue;
        }

        if (
            !activeSessions.length &&
            !inactiveSessions.length &&
            !archivedSessions.length &&
            !officialThreadRows.length
        )
            continue;
        const refSession = activeSessions[0] || inactiveSessions[0] || officialThreadRows[0] || archivedSessions[0];
        const gitStatus = refSession ? getSessionProjectGitStatus(refSession.id) : null;
        const worktreeMarker = '/.dev/worktree/';
        const wtIndex = group.path.indexOf(worktreeMarker);
        const isWorktree = wtIndex !== -1;
        const worktreeName = isWorktree ? group.path.slice(wtIndex + worktreeMarker.length) : null;

        const machineProjects = projectsByMachine.get(group.machineId) ?? [];
        machineProjects.push({
            latestAt: group.sessions.find((session) => session.active)?.createdAt ?? group.sessions[0]?.createdAt ?? 0,
            project: {
                key,
                icon,
                displayName,
                path: group.path,
                displayPath,
                machineId: group.machineId,
                machineName,
                branch: gitStatus?.branch ?? null,
                isWorktree,
                worktreeName,
                linesAdded: gitStatus?.unstagedLinesAdded ?? 0,
                linesRemoved: gitStatus?.unstagedLinesRemoved ?? 0,
                archived: custom?.archived === true,
                activeSessions,
                inactiveSessions,
                archivedSessions,
                officialCodexThreads: officialThreadRows,
            },
        });
        projectsByMachine.set(group.machineId, machineProjects);
    }

    // A background desktop discovery must not reorder the user's active work.
    const byAgentHubActivity = (a: ProjectGroupListEntry, b: ProjectGroupListEntry) =>
        Number(b.project.activeSessions.length > 0) - Number(a.project.activeSessions.length > 0) ||
        b.latestAt - a.latestAt ||
        a.project.key.localeCompare(b.project.key);
    const machineGroups = Array.from(projectsByMachine.values())
        .map((projects) => projects.sort(byAgentHubActivity))
        .sort((left, right) => byAgentHubActivity(left[0], right[0]));

    for (const projects of machineGroups) {
        const firstProject = projects[0]?.project;
        if (!firstProject) {
            continue;
        }

        listData.push({
            type: 'machine-separator',
            machineId: firstProject.machineId,
            machineName: firstProject.machineName,
        });

        for (const entry of projects) {
            listData.push({
                type: 'project-group',
                project: entry.project,
            });
        }
    }

    return listData;
}
