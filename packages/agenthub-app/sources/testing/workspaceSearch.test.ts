import { expect, it, vi, afterEach } from 'vitest';
import React from 'react';
import { getRelativePath } from '@/hooks/useGetPath';
import { parseBranchSummary, parseCurrentBranch, getBranchStatus } from '@/sync/git-parsers/parseBranch';
import { useSearch } from '@/hooks/useSearch';
import { useAutocompleteSession } from '@/hooks/useAutocompleteSession';
import { useAsyncCommand } from '@/hooks/useAsyncCommand';
const { act, create } = require('react-test-renderer');
afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

it('only removes a complete project directory prefix on either platform', () => {
    const posix = { path: '/repo' } as any;
    expect(getRelativePath(posix, '/repo-other/main.ts')).toBe('/repo-other/main.ts');
    expect(getRelativePath(posix, '/repo/main.ts')).toBe('main.ts');
    expect(getRelativePath({ path: 'C:/repo' } as any, 'C:\\repo\\src\\a')).toBe('src/a');
});
it('retains all branches and never marks a worktree as the current checkout', () => {
    const value = parseBranchSummary('* main abc123 Commit\n  develop 4444 other\n+ topic ff00 notes\n');
    expect(value.all).toEqual(['main', 'develop', 'topic']);
    expect(value.current).toBe('main');
    expect(getBranchStatus('+')).toBe('worktree');
    expect(value.branches.topic.current).toBe(false);
    expect(parseCurrentBranch('  ')).toBeNull();
    expect(parseBranchSummary('* (HEAD detached at abc123)').detached).toBe(true);
});

it('searches the newest term even if the old read hangs and cancels retries on unmount', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.useFakeTimers();
    let finish!: (rows: string[]) => void;
    const read = vi.fn((term: string) =>
        term === 'a'
            ? new Promise<string[]>((resolve) => {
                  finish = resolve;
              })
            : term === 'bad'
              ? Promise.reject(new Error('offline'))
              : Promise.resolve([term]),
    );
    let result!: ReturnType<typeof useSearch<string>>;
    function Search({ query }: { query: string }) {
        result = useSearch(query, read);
        return null;
    }
    const element = (query: string) => React.createElement(Search, { query });
    let view: ReturnType<typeof create>;
    await act(async () => {
        view = create(element('a'));
    });
    await act(async () => vi.advanceTimersByTimeAsync(301));
    await act(async () => view.update(element('ab')));
    await act(async () => vi.advanceTimersByTimeAsync(301));
    expect(result.results).toEqual(['ab']);
    await act(async () => finish(['stale']));
    expect(result.results).toEqual(['ab']);
    await act(async () => view.update(element('bad')));
    await act(async () => vi.advanceTimersByTimeAsync(301));
    await act(async () => view.unmount());
    await vi.advanceTimersByTimeAsync(5000);
    expect(read).toHaveBeenCalledTimes(3);
});
it('suggests a slash command and prevents concurrent submission', async () => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const command = vi.fn(async () => {});
    let values!: ReturnType<typeof useAutocompleteSession>;
    let run!: () => Promise<void>;
    function Command({ q }: { q: string }) {
        values = useAutocompleteSession(q, q.length);
        run = useAsyncCommand(command)[1];
        return null;
    }
    let view: ReturnType<typeof create>;
    await act(async () => {
        view = create(React.createElement(Command, { q: '/co' }));
    });
    expect(values).toEqual([{ text: '/compact' }]);
    await act(async () => {
        await Promise.all([run(), run()]);
    });
    expect(command).toHaveBeenCalledOnce();
    await act(async () => view.update(React.createElement(Command, { q: '@src' })));
    expect(values).toEqual([]);
    await act(async () => view.unmount());
});
