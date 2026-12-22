import {
    saveSessionDrafts,
    saveSessionPermissionModes,
    saveSessionModelModes,
    saveSessionEffortLevels,
} from './persistence';
import { buildSessionListViewData } from './storageProjection';

import type { StorageState } from './storageState';
import type { StoreApi } from 'zustand';

export function sessionPreferenceActions(
    set: StoreApi<StorageState>['setState'],
    buildCurrentViewStateMap: (
        state: StorageState,
    ) => Pick<StorageState, 'sessionLastViewedAt' | 'sessionUnviewedCompletionAt'>,
): Pick<
    StorageState,
    'updateSessionDraft' | 'updateSessionPermissionMode' | 'updateSessionModelMode' | 'updateSessionEffortLevel'
> {
    return {
        updateSessionDraft: (sessionId: string, draft: string | null) =>
            set((state) => {
                const session = state.sessions[sessionId];
                if (!session) return state;

                // Don't store empty strings, convert to null
                const normalizedDraft = draft?.trim() ? draft : null;

                // Collect all drafts for persistence
                const allDrafts: Record<string, string> = {};
                Object.entries(state.sessions).forEach(([id, sess]) => {
                    if (id === sessionId) {
                        if (normalizedDraft) {
                            allDrafts[id] = normalizedDraft;
                        }
                    } else if (sess.draft) {
                        allDrafts[id] = sess.draft;
                    }
                });

                // Persist drafts
                saveSessionDrafts(allDrafts);

                const updatedSessions = {
                    ...state.sessions,
                    [sessionId]: {
                        ...session,
                        draft: normalizedDraft,
                    },
                };

                return {
                    ...state,
                    sessions: updatedSessions,
                    sessionListViewData: buildSessionListViewData(
                        updatedSessions,
                        state.settings.hideInactiveSessions,
                        buildCurrentViewStateMap(state),
                    ),
                };
            }),
        updateSessionPermissionMode: (sessionId: string, mode: string) =>
            set((state) => {
                const session = state.sessions[sessionId];
                if (!session) return state;

                // Update the session with the new permission mode
                const updatedSessions = {
                    ...state.sessions,
                    [sessionId]: {
                        ...session,
                        permissionMode: mode,
                    },
                };

                // Collect all permission modes for persistence
                const allModes: Record<string, string> = {};
                Object.entries(updatedSessions).forEach(([id, sess]) => {
                    if (sess.permissionMode && sess.permissionMode !== 'default') {
                        allModes[id] = sess.permissionMode;
                    }
                });

                // Persist permission modes (only non-default values to save space)
                saveSessionPermissionModes(allModes);

                // No need to rebuild sessionListViewData since permission mode doesn't affect the list display
                return {
                    ...state,
                    sessions: updatedSessions,
                };
            }),
        updateSessionModelMode: (sessionId: string, mode: string) =>
            set((state) => {
                const session = state.sessions[sessionId];
                if (!session) return state;

                // Update the session with the new model mode
                const updatedSessions = {
                    ...state.sessions,
                    [sessionId]: {
                        ...session,
                        modelMode: mode,
                    },
                };

                // Persist model modes so the selection survives app restart (#1028).
                // Only non-default values are kept — matches the permissionMode pattern above.
                const allModes: Record<string, string> = {};
                Object.entries(updatedSessions).forEach(([id, sess]) => {
                    if (sess.modelMode && sess.modelMode !== 'default') {
                        allModes[id] = sess.modelMode;
                    }
                });
                saveSessionModelModes(allModes);

                // No need to rebuild sessionListViewData since model mode doesn't affect the list display
                return {
                    ...state,
                    sessions: updatedSessions,
                };
            }),
        updateSessionEffortLevel: (sessionId: string, level: string) =>
            set((state) => {
                const session = state.sessions[sessionId];
                if (!session) return state;

                const updatedSessions = {
                    ...state.sessions,
                    [sessionId]: {
                        ...session,
                        effortLevel: level,
                    },
                };

                // Persist effort levels so the selection survives app restart (#1028).
                const allLevels: Record<string, string> = {};
                Object.entries(updatedSessions).forEach(([id, sess]) => {
                    if (sess.effortLevel) {
                        allLevels[id] = sess.effortLevel;
                    }
                });
                saveSessionEffortLevels(allLevels);

                return {
                    ...state,
                    sessions: updatedSessions,
                };
            }),
    };
}
