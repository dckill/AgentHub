/**
 * Stale-while-revalidate hook for git status files.
 *
 * On first visit (no cache): shows isLoading=true while fetching.
 * On subsequent visits (e.g. returning from file view): renders cached data
 * instantly from the Zustand store, refreshes silently in the background.
 * The component only re-renders if the fetched data actually differs from cache.
 */

import * as React from 'react';
import { useIsFocused } from '@react-navigation/native';
import { getGitStatusFiles } from '@/sync/gitStatusFiles';
import { storage, useSession, useSessionGitStatusFiles } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { classifyGitStatusLoadResult } from '@/hooks/gitStatusLoadState';

export function useGitStatusFiles(sessionId: string) {
    const cached = useSessionGitStatusFiles(sessionId);
    const session = useSession(sessionId);
    const [isFetching, setIsFetching] = React.useState(false);
    const [hasError, setHasError] = React.useState(false);
    const focused = useIsFocused();
    const latest = React.useRef(0);
    const cachedState = classifyGitStatusLoadResult(cached);

    const refresh = React.useCallback(async () => {
        const generation = sync.getAccountGeneration();
        const request = ++latest.current;
        const isCurrent = () =>
            request === latest.current && generation !== null && sync.getAccountGeneration() === generation;
        if (!isCurrent()) return;
        setIsFetching(true);
        setHasError(false);
        try {
            const result = await getGitStatusFiles(sessionId, (paths) => {
                if (isCurrent() && !storage.getState().sessionGitStatusFiles[sessionId]) {
                    storage.getState().applyGitStatusFiles(sessionId, paths);
                }
            });
            if (!isCurrent()) return;
            const resultState = classifyGitStatusLoadResult(result);
            if (resultState.kind === 'ready') {
                storage.getState().applyGitStatusFiles(sessionId, resultState.data);
            } else if (resultState.kind === 'not-repo') {
                storage.getState().applyGitStatusFiles(sessionId, null);
            } else {
                setHasError(true);
            }
        } catch (error) {
            if (!isCurrent()) return;
            console.error('Failed to load git status files:', error);
            setHasError(true);
        } finally {
            if (isCurrent()) setIsFetching(false);
        }
    }, [sessionId]);

    // A focused mount (including direct web entry) and each return need one refresh.
    // Invalidate older reads on blur so they cannot overwrite the next screen's snapshot.
    React.useEffect(() => {
        if (focused) void refresh();
        return () => {
            latest.current++;
        };
    }, [focused, refresh, session?.metadata?.path]);

    return {
        data: cachedState.kind === 'ready' ? cachedState.data : null,
        // Only show loading spinner when there's no cached data yet
        isLoading: cachedState.kind !== 'ready' && isFetching,
        error: hasError || cachedState.kind === 'error',
        refresh,
    };
}
