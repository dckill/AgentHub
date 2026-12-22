import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/sessionUtils', () => ({
    getSessionName: (session: any) => session.metadata?.name ?? session.id,
    getSessionSubtitle: (session: any) => session.metadata?.path ?? '',
}));

vi.mock('@/components/tools/knownTools', () => ({ isMutableTool: () => false }));
vi.mock('@/utils/sessionActivity', () => ({ inferThinkingFromMessages: () => null }));
vi.mock('./sync', () => ({ sync: { refreshSessions: vi.fn() } }));
vi.mock('./persistence', () => ({
    loadSettings: () => ({ settings: { projectCustomizations: {}, hideInactiveSessions: false }, version: 1 }),
    saveSettings: vi.fn(),
    loadLocalSettings: () => ({}),
    saveLocalSettings: vi.fn(),
    loadPurchases: () => ({}),
    savePurchases: vi.fn(),
    loadProfile: () => ({}),
    saveProfile: vi.fn(),
    loadSessionDrafts: () => ({}),
    saveSessionDrafts: vi.fn(),
    loadSessionPermissionModes: () => ({}),
    saveSessionPermissionModes: vi.fn(),
    loadSessionModelModes: () => ({}),
    saveSessionModelModes: vi.fn(),
    loadSessionEffortLevels: () => ({}),
    saveSessionEffortLevels: vi.fn(),
    loadSessionLastViewedAt: () => ({}),
    saveSessionLastViewedAt: vi.fn(),
    loadSessionLastViewedState: () => ({}),
    saveSessionLastViewedState: vi.fn(),
    loadSessionUnviewedCompletionAt: () => ({}),
    saveSessionUnviewedCompletionAt: vi.fn(),
}));

import { settingsDefaults } from './settings';
import { storage } from './storage';
import type { Session } from './storageTypes';

function inactiveSession(index: number): Session {
    return {
        id: `inactive-${index}`,
        seq: index,
        createdAt: index,
        updatedAt: index,
        active: false,
        activeAt: index,
        metadata: {
            machineId: 'machine-1',
            path: `/repo/${index}`,
            host: 'host',
            homeDir: '/home/user',
            flavor: 'codex',
        },
        metadataVersion: 1,
        agentState: null,
        agentStateVersion: 1,
        thinking: false,
        thinkingAt: index,
        presence: 0,
    };
}

describe('storage inactive message retention', () => {
    beforeEach(() => {
        storage.getState().resetAccountState();
        storage.setState({
            settings: { ...settingsDefaults, projectCustomizations: {}, hideInactiveSessions: false },
            sessions: {},
            sessionMessages: {},
            sessionLastViewedAt: {},
            sessionLastViewedState: {},
            sessionUnviewedCompletionAt: {},
        });
    });

    it.each([
        [
            'message',
            () =>
                storage.getState().applyMessages('inactive-0', [
                    {
                        role: 'user',
                        content: { type: 'text', text: 'late message' },
                        id: 'late-message',
                        localId: null,
                        createdAt: 100,
                        isSidechain: false,
                    },
                ]),
        ],
        ['load error', () => storage.getState().applyMessagesLoadError('inactive-0', 'network')],
        ['loaded state', () => storage.getState().applyMessagesLoaded('inactive-0')],
        ['history state', () => storage.getState().applyMessageHistoryState('inactive-0', { isLoadingBefore: true })],
    ])('does not resurrect an evicted inactive session after a delayed %s update', (_label, applyDelayedUpdate) => {
        const sessions = Array.from({ length: 25 }, (_, index) => inactiveSession(index));
        for (const session of sessions) {
            storage.getState().applyMessagesLoadError(session.id, 'timeout');
        }
        storage.getState().applySessions(sessions);

        expect(Object.keys(storage.getState().sessionMessages)).toHaveLength(20);
        expect(storage.getState().sessionMessages['inactive-0']).toBeUndefined();

        applyDelayedUpdate();

        expect(Object.keys(storage.getState().sessionMessages)).toHaveLength(20);
        expect(storage.getState().sessionMessages['inactive-0']).toBeUndefined();
    });
});

it('restores an all-inactive account after cold start, refresh and a runner restart without duplicating history', async () => {
    const { visibleSessionHistory } = await import('./visibleSessionHistory');
    const rows = Array.from({ length: 32 }, (_, i) => {
        const session = inactiveSession(i);
        return {
            ...session,
            runnerEpoch: 2,
            metadata: {
                ...session.metadata!,
                path: '/repo',
                flavor: i % 2 ? 'claude' : 'codex',
                ...(i < 5 ? {} : { lifecycleState: 'archived', archivedBy: 'cli', archiveReason: 'Session ended' }),
            },
        } as Session;
    });
    const project = () =>
        storage.getState().projectListViewData?.find((item) => item.type === 'project-group')!.project;
    const oldest = rows[0];
    storage.getState().resetAccountState();
    storage.setState({ settings: { ...settingsDefaults, hideInactiveSessions: false } });
    storage.getState().applySessions(rows, true);
    expect(project()?.inactiveSessions).toHaveLength(32);
    expect(project()?.activeSessions).toHaveLength(0);
    for (const row of rows.slice(1)) storage.getState().applyMessagesLoaded(row.id);
    expect(storage.getState().sessionMessages[oldest.id]).toBeUndefined();
    const close = visibleSessionHistory.watch(oldest.id);
    try {
        storage.getState().applyMessages(oldest.id, [
            {
                role: 'user',
                content: { type: 'text', text: 'history' },
                id: 'original',
                localId: null,
                createdAt: 10,
                isSidechain: false,
            },
        ]);
        storage.getState().applySessions(rows, true);
        expect(storage.getState().sessionMessages[oldest.id]?.messages).toHaveLength(1);
        storage.getState().applySessions([
            {
                ...oldest,
                active: true,
                activeAt: 100,
                runnerEpoch: 3,
                metadataVersion: 2,
                metadata: { ...oldest.metadata!, lifecycleState: 'running' },
            },
        ]);
        expect(project()?.activeSessions.map((s) => s.id)).toEqual([oldest.id]);
        expect(project()?.inactiveSessions).toHaveLength(31);
        expect(project()?.inactiveSessions?.some((s) => s.id === oldest.id)).toBe(false);
        expect(storage.getState().sessionMessages[oldest.id]?.messages).toHaveLength(1);
    } finally {
        close();
        storage.getState().resetAccountState();
    }
});
