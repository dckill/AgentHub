import React from 'react';
import { apiSocket } from '@/sync/apiSocket';
import { sync } from '@/sync/sync';
import type { SessionRowData } from '@/sync/storage';
import { desktopTitle, recentDesktopTitle } from '@/utils/desktopTitle';

// No transcript is cached. Scope the short derived label to this account and revision.
const titles = new Map<string, string>();
export function useDesktopTitles(rows: SessionRowData[], generation: number | null, enabled: boolean) {
    const [revision, refresh] = React.useReducer((n) => n + 1, 0);
    const key = (row: SessionRowData) => JSON.stringify([generation, row.id, row.path, row.activeAt]);
    React.useEffect(() => {
        if (!enabled || generation === null) return;
        const controller = new AbortController();
        const current = () => !controller.signal.aborted && sync.getAccountGeneration() === generation;
        async function load() {
            for (const row of rows) {
                if (!current()) return;
                const claude = row.source === 'official-claude';
                const id = claude ? row.claudeSessionId : row.codexThreadId;
                const cacheKey = key(row);
                if (
                    !row.desktopPreview ||
                    !id ||
                    !row.machineId ||
                    !row.path ||
                    titles.has(cacheKey) ||
                    desktopTitle(row.name, row.path)
                )
                    continue;
                try {
                    const preview = await apiSocket.machineRPC(
                        row.machineId,
                        'desktop-session-preview',
                        { id, provider: claude ? 'claude' : 'codex', cwd: row.path },
                        { signal: controller.signal },
                    );
                    if (!current()) return;
                    titles.set(cacheKey, recentDesktopTitle(preview.messages, row.path));
                    if (titles.size > 250) titles.delete(titles.keys().next().value!);
                    refresh();
                } catch {
                    if (!current()) return;
                }
            }
        }
        void load();
        return () => controller.abort();
    }, [enabled, generation, rows]);
    return React.useMemo(
        () =>
            rows.map((row) => {
                const title = titles.get(key(row));
                return title ? { ...row, name: title } : row;
            }),
        [rows, generation, revision],
    );
}
