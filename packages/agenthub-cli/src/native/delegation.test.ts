import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll } from 'vitest';
import { withReviewLock } from '../persistence';
import { configuration } from '../configuration';
import { expect, it, vi } from 'vitest';
import { previewReview, runReview, reviewArgs, reviewEnvironment } from './delegation';

vi.mock('../configuration', async () => {
    const { mkdtempSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'agenthub-delegation-'));
    return { configuration: { agentHubHomeDir: dir, logsDir: dir } };
});
afterAll(async () => {
    const { tmpdir } = await import('node:os');
    if (configuration.agentHubHomeDir.startsWith(join(tmpdir(), 'agenthub-delegation-'))) {
        rmSync(configuration.agentHubHomeDir, { recursive: true, force: true });
    }
});
it('serializes independent reviews and releases after an exception', async () => {
    const path = join(configuration.agentHubHomeDir, 'test-review.lock');
    await expect(
        withReviewLock(path, async () => {
            await expect(withReviewLock(path, async () => true)).rejects.toThrow('already active');
            throw new Error('fixture');
        }),
    ).rejects.toThrow('fixture');
    await expect(withReviewLock(path, async () => true)).resolves.toBe(true);
});

it('uses a fixed read-only child without inherited provider secrets or tool access', () => {
    const args = reviewArgs('/schema', '/output');
    expect(args).toContain('read-only');
    expect(args).toContain('--ignore-user-config');
    expect(args).toContain('shell_tool');
    expect(args.at(-1)).toBe('-');
    expect(reviewEnvironment({ PATH: 'p', ANTHROPIC_API_KEY: 'secret', AGENTHUB_TOKEN: 'x' })).toEqual({ PATH: 'p' });
});

it('keeps untrusted summaries and patches out of argv and validates all output', async () => {
    const command = vi
        .fn()
        .mockResolvedValueOnce('a'.repeat(40))
        .mockResolvedValueOnce('diff --git a/f b/f')
        .mockResolvedValueOnce('bad output');
    const request = { baseCommit: 'aaaaaaa', summary: '$(attack)', cwd: '/work', signal: new AbortController().signal };
    const git = vi.fn().mockResolvedValueOnce('a'.repeat(40)).mockResolvedValueOnce('diff --git a/f b/f');
    const preview = await previewReview(request, git);
    expect(preview.files).toEqual(['a/f b/f']);
    await expect(runReview({ ...request, expectedDigest: preview.digest }, command)).resolves.toMatchObject({
        invalid: 'bad output',
    });
    expect(command).toHaveBeenCalledTimes(3);
    expect(command.mock.calls[2][1]).not.toContain(request.summary);
    expect(command.mock.calls[2][2].stdin).toContain(request.summary);
});

it('refuses option injection or an empty patch before starting Codex', async () => {
    const command = vi.fn().mockResolvedValueOnce('b'.repeat(40)).mockResolvedValueOnce('');
    const request = {
        baseCommit: '--help',
        expectedDigest: 'c'.repeat(64),
        summary: 'review',
        cwd: '/work',
        signal: new AbortController().signal,
    };
    await expect(runReview(request, command)).rejects.toThrow();
    expect(command).not.toHaveBeenCalled();
    await expect(runReview({ ...request, baseCommit: 'bbbbbbb' }, command)).rejects.toThrow();
    expect(command).toHaveBeenCalledTimes(2);
});

it.each(['patch', 'sourceTurnId', 'summary', 'parentSessionId', 'cwd'])(
    'does not invoke Codex after %s changes',
    async (field) => {
        const request = {
            baseCommit: 'aaaaaaa',
            sourceTurnId: 'turn',
            parentSessionId: 's',
            summary: 'summary',
            cwd: '/repo',
            signal: new AbortController().signal,
        };
        const patch = 'diff --git a/a b/a';
        const git = vi.fn().mockResolvedValueOnce('a'.repeat(40)).mockResolvedValueOnce(patch);
        const { digest } = await previewReview(request, git);
        git.mockResolvedValueOnce('a'.repeat(40)).mockResolvedValueOnce(field === 'patch' ? patch + 'changed' : patch);
        await expect(runReview({ ...request, [field]: 'changed', expectedDigest: digest }, git)).rejects.toThrow(
            'snapshot changed',
        );
        expect(git).toHaveBeenCalledTimes(4);
    },
);
