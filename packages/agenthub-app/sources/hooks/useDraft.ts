import { useEffect, useRef, useCallback } from 'react';
import { AppState, AppStateStatus } from 'react-native';
import { storage } from '@/sync/storage';
import { useIsFocused } from '@react-navigation/native';

interface UseDraftOptions {
    autoSaveInterval?: number; // in milliseconds, default 2000
}

export function useDraft(
    sessionId: string | null | undefined,
    value: string,
    onChange: (value: string) => void,
    options: UseDraftOptions = {}
) {
    const { autoSaveInterval = 2000 } = options;
    const saveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const lastSavedValue = useRef<string>('');
    const isFocused = useIsFocused();

    // Save draft to storage
    const saveDraft = useCallback((draft: string) => {
        if (!sessionId) return;

        storage.getState().updateSessionDraft(sessionId, draft);
        lastSavedValue.current = draft;
    }, [sessionId]);

    // Keep a separate snapshot for each mounted session. Cleanup must never
    // persist the previous keystroke over a newer value or a cleared draft.
    const latest = useRef('');
    const restoring = useRef(false);
    useEffect(() => {
        if (!sessionId || !isFocused) return;
        const draft = storage.getState().sessions[sessionId]?.draft ?? '';
        lastSavedValue.current = draft;
        latest.current = draft;
        restoring.current = true;
        onChange(draft);
        return () => {
            if (latest.current !== lastSavedValue.current) saveDraft(latest.current);
        };
    }, [sessionId, isFocused, saveDraft, onChange]);

    useEffect(() => {
        if (!sessionId || !isFocused) return;
        if (restoring.current) {
            restoring.current = false;
            return;
        }
        latest.current = value;
        if (value === lastSavedValue.current) return;
        if (!value.trim() || !lastSavedValue.current.trim()) {
            saveDraft(value);
            return;
        }
        const timer = setTimeout(() => saveDraft(value), autoSaveInterval);
        saveTimeoutRef.current = timer;
        return () => clearTimeout(timer);
    }, [value, sessionId, isFocused, autoSaveInterval, saveDraft]);

    useEffect(() => {
        if (!sessionId || !isFocused) return;
        const subscription = AppState.addEventListener('change', (state: AppStateStatus) => {
            if (state !== 'active' && latest.current !== lastSavedValue.current) saveDraft(latest.current);
        });
        return () => subscription.remove();
    }, [sessionId, isFocused, saveDraft]);

    // Clear draft (used after message is sent)
    const clearDraft = useCallback(() => {
        if (!sessionId) return;

        if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
        latest.current = '';
        storage.getState().updateSessionDraft(sessionId, null);
        lastSavedValue.current = '';
    }, [sessionId]);

    return {
        clearDraft
    };
}