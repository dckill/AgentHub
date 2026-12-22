import { create } from 'zustand';
import type { SessionControlState } from '@artsum/agenthub-wire';
import { getOrCreateDeviceId } from './deviceIdentity';

export type SessionControlMode = 'unknown' | 'unclaimed' | 'controller' | 'observer';

export interface SessionControlView extends SessionControlState {
    mode: SessionControlMode;
}

interface SessionControlStore {
    deviceId: string;
    sessions: Record<string, SessionControlView>;
    apply: (state: SessionControlState) => void;
    clear: () => void;
    get: (sessionId: string) => SessionControlView;
}

function resolveMode(state: SessionControlState, deviceId: string): SessionControlMode {
    if (!state.activeDeviceId) return 'unclaimed';
    return state.activeDeviceId === deviceId ? 'controller' : 'observer';
}

const unknownState = (sessionId: string): SessionControlView => ({
    sessionId,
    activeDeviceId: null,
    activeDeviceAt: null,
    controlEpoch: 0,
    mode: 'unknown',
});

export const useSessionControlStore = create<SessionControlStore>((set, get) => ({
    deviceId: getOrCreateDeviceId(),
    sessions: {},
    apply: (state) => set((current) => {
        const previous = current.sessions[state.sessionId];
        if (!Number.isSafeInteger(state.controlEpoch) || state.controlEpoch < 0) return current;
        if (previous && state.controlEpoch < previous.controlEpoch) return current;
        const conflict = previous && state.controlEpoch === previous.controlEpoch
            && (previous.activeDeviceId !== state.activeDeviceId || previous.mode === 'unknown');
        return { sessions: {
            ...current.sessions,
            [state.sessionId]: { ...state, mode: conflict ? 'unknown' : resolveMode(state, current.deviceId) },
        } };
    }),
    clear: () => set({ sessions: {} }),
    get: (sessionId) => get().sessions[sessionId] ?? unknownState(sessionId),
}));

export const sessionControlStore = useSessionControlStore;
