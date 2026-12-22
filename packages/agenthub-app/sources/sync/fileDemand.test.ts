import { it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getGitStatusFiles } from './gitStatusFiles';
const exec = vi.hoisted(() => vi.fn());
vi.mock('./ops', () => ({ sessionExec: exec, machineExec: vi.fn() }));
vi.mock('./storage', () => ({ storage: { getState: () => ({ sessions: { s: { metadata: { path: '/repo' } } } }) } }));
beforeEach(() => exec.mockReset());
const ok = (stdout: string) => ({ success: true, exitCode: 0, stdout });
it('does not read files or patches while listing git changes', () => {
    const source = readFileSync(join(__dirname, '../app/(app)/session/[id]/files.tsx'), 'utf8');
    expect(source).not.toMatch(/usePrefetchFileContents|loadFilePreviewContent|buildGitFileDiffExec/);
});
it('only asks for status for clean or untracked worktrees', async () => {
    exec.mockResolvedValueOnce(ok('? a.txt\n')).mockResolvedValue(ok(''));
    const result = await getGitStatusFiles('s');
    expect(result?.totalUnstaged).toBe(1);
    expect(exec).toHaveBeenCalledTimes(1);
});
it('publishes paths before requesting just the needed statistics', async () => {
    const paths = vi.fn();
    exec.mockResolvedValueOnce(ok('1 .M N... 100644 100644 100644 1234567 1234567 a.txt\n')).mockResolvedValue(
        ok('3\t1\ta.txt\n'),
    );
    const result = await getGitStatusFiles('s', paths);
    expect(paths.mock.calls[0]?.[0].unstagedFiles[0].fullPath).toBe('a.txt');
    expect(paths.mock.invocationCallOrder[0]).toBeLessThan(exec.mock.invocationCallOrder[1]);
    expect(exec).toHaveBeenCalledTimes(2);
    expect(result?.unstagedFiles[0]).toMatchObject({ linesAdded: 3, linesRemoved: 1 });
});
