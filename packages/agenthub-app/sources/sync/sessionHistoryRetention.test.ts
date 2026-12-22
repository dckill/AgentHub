import { expect, it, vi } from 'vitest';
vi.mock('./storageProjection', () => ({ isSessionActive: (session: Session) => session.active }));
import { visibleSessionHistory } from './visibleSessionHistory';
import {
    applyBoundedSessionMessageUpdate,
    boundSessionMessages,
    preserveNewerLocalArchiveProjection,
} from './storageSessionProjection';
import type { Session } from './storageTypes';
import type { SessionMessages } from './storage';

it('keeps a newly opened old conversation when 20 more recent inactive histories are loaded', () => {
    const sessions: Record<string, Session> = {};
    const loaded: Record<string, SessionMessages> = {};
    for (let i = 0; i < 21; i++) {
        sessions['s' + i] = { active: false, updatedAt: i } as Session;
        if (i) loaded['s' + i] = {} as SessionMessages;
    }
    const oldest = { isLoaded: true } as SessionMessages;
    const close = visibleSessionHistory.watch('s0');
    try {
        const next = applyBoundedSessionMessageUpdate(sessions, loaded, 's0', oldest);
        expect(next.s0).toBe(oldest);
        expect(Object.keys(next)).toHaveLength(21);
        expect(boundSessionMessages(sessions, next).s0).toBe(oldest);
        close();
        expect(boundSessionMessages(sessions, next).s0).toBeUndefined();
    } finally {
        close();
    }
});

it('protects a focused old session across snapshots and multiple viewers without leaking across accounts', () => {
    const sessions: Record<string, Session> = {};
    const loaded: Record<string, SessionMessages> = {};
    for (let i = 0; i < 23; i++) {
        sessions['s' + i] = { active: false, updatedAt: i } as Session;
        loaded['s' + i] = {} as SessionMessages;
    }
    const first = visibleSessionHistory.watch('s0');
    const second = visibleSessionHistory.watch('s0');
    try {
        first();
        expect(boundSessionMessages(sessions, loaded).s0).toBe(loaded.s0);
        expect(Object.keys(boundSessionMessages(sessions, loaded))).toHaveLength(21);
        visibleSessionHistory.clear();
        const next = visibleSessionHistory.watch('s0');
        second();
        expect([...visibleSessionHistory.ids()]).toEqual(['s0']);
        next();
        expect(boundSessionMessages(sessions, loaded).s0).toBeUndefined();
    } finally {
        visibleSessionHistory.clear();
    }
});

it('does not apply an old local archive over a newer runner or a newer metadata version', () => {
    const old = {
        active: false,
        runnerEpoch: 2,
        metadataVersion: 7,
        metadata: { lifecycleState: 'archived', archivedBy: 'user', lifecycleStateSince: 900 },
    } as Session;
    for (const change of [{ runnerEpoch: 3 }, { metadataVersion: 8 }]) {
        const current = {
            ...old,
            ...change,
            active: true,
            metadata: { lifecycleState: 'running', lifecycleStateSince: 100 },
        } as Session;
        expect(preserveNewerLocalArchiveProjection(old, current)).toEqual(current);
    }
});

it('shares one reconnect watcher per conversation and retires the old account on switch', () => {
    const release = vi.fn();
    const sync = { getAccountGeneration: vi.fn(() => 1), watchVisibleSession: vi.fn(() => release) };
    const closeChat = visibleSessionHistory.watch('same-id', sync);
    const closeDetails = visibleSessionHistory.watch('same-id', sync);
    expect(sync.watchVisibleSession).toHaveBeenCalledTimes(1);
    closeChat();
    expect(release).not.toHaveBeenCalled();
    sync.getAccountGeneration.mockReturnValue(2);
    const closeNew = visibleSessionHistory.watch('same-id', sync);
    expect(release).toHaveBeenCalledTimes(1);
    closeDetails();
    expect(visibleSessionHistory.has('same-id')).toBe(true);
    closeNew();
    expect(release).toHaveBeenCalledTimes(2);
    expect([...visibleSessionHistory.ids()]).toEqual([]);
});
