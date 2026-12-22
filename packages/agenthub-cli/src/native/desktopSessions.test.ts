import { it, expect } from 'vitest';
import { mkdtemp, writeFile, appendFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readDesktopText, createDesktopPages, desktopPath } from './desktopSessions';

it.each(['claude', 'codex'] as const)('reads only text with a revision for %s', async (provider) => {
    const dir = await mkdtemp(join(tmpdir(), 'desktop-preview-'));
    try {
        const file = join(dir, 'session.jsonl');
        const msg = {
            role: 'assistant',
            content: [
                { type: 'text', text: 'hello' },
                { type: 'tool_result', text: 'ignore' },
            ],
        };
        const line =
            JSON.stringify(
                provider === 'claude'
                    ? { type: 'assistant', message: msg }
                    : { type: 'response_item', payload: { type: 'message', ...msg } },
            ) + '\n';
        await writeFile(file, line.repeat(45));
        const target = { provider, id: 'native', cwd: '/repo' };
        const p = await readDesktopText(target, file, dir);
        expect(p.truncated).toBe(true);
        expect(p.messages).toHaveLength(40);
        expect(p.messages[0]).toEqual({ role: 'assistant', text: 'hello' });
        await appendFile(file, line);
        expect((await readDesktopText(target, file, dir)).revision).not.toEqual(p.revision);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
});
it('pages a fixed snapshot and rejects unrelated or stale cursors', () => {
    const open = createDesktopPages();
    const threads = Array.from({ length: 122 }, (_, i) => ({
        machineId: 'pc',
        id: String(i),
        title: 'a',
        updatedAt: 5,
        cwd: '/repo',
        archived: false,
    }));
    const page = open({ paths: ['/repo'] }, threads);
    expect(page.threads).toHaveLength(50);
    expect(() => open({ cursor: page.nextCursor }, [])).toThrow();
    const next = open({ paths: ['/repo'], cursor: page.nextCursor }, []);
    expect(next.threads[0].id).toEqual('50');
    expect(() => open({ paths: ['/repo'], cursor: page.nextCursor }, [])).toThrow();
    expect(open({ paths: ['/repo'], cursor: next.nextCursor }, []).threads).toHaveLength(22);
    expect(desktopPath('C:\\Repo\\')).toEqual(desktopPath('c:/repo'));
    expect(desktopPath('/Repo')).not.toEqual(desktopPath('/repo'));
});

it('only reuses the most recent journal entry for this machine, path, agent and thread', async () => {
    const { findDesktopBinding } = await import('./desktopSessions');
    const metadata = { machineId: 'pc', path: '/repo', codexThreadId: 'a' };
    const history = {
        old: { metadata, savedAt: 1 },
        current: { metadata, savedAt: 3 },
        side: { metadata: { ...metadata, isSideChat: true }, savedAt: 7 },
        moved: { metadata: { ...metadata, path: '/next' }, savedAt: 5 },
    };
    expect(findDesktopBinding(history, 'pc', { provider: 'codex', cwd: '/repo', id: 'a' })?.[0]).toBe('current');
    expect(findDesktopBinding(history, 'pc', { provider: 'claude', cwd: '/repo', id: 'a' })).toBeUndefined();
    expect(findDesktopBinding(history, 'mac', { provider: 'codex', cwd: '/repo', id: 'a' })).toBeUndefined();
});

it('serializes 100 competing first sends, rejects stale views, and releases expired grants', async () => {
    const { createDesktopClaimGate } = await import('./desktopSessions');
    let now = 0,
        launches = 0;
    const gate = createDesktopClaimGate(() => now);
    const target = { id: 'same', provider: 'codex' as const, cwd: '/p', revision: '1' };
    const inspect = async () => ({ messages: [], revision: '1', busy: false, truncated: false });
    const launch = async () => ({ type: 'success' as const, sessionId: String(++launches) });
    const grants = await Promise.all(Array.from({ length: 100 }, () => gate(target, inspect, launch)));
    expect(grants.filter((g) => g.type === 'success')).toHaveLength(1);
    expect((await gate(target, inspect, launch)).type).toBe('error');
    expect((await gate({ ...target, provider: 'claude' }, inspect, launch)).type).toBe('success');
    now += 31000;
    expect(await gate({ ...target, revision: '0' }, inspect, launch)).toMatchObject({
        errorMessage: 'DESKTOP_CHANGED',
    });
    expect((await gate(target, inspect, launch)).type).toBe('success');
    expect(launches).toBe(3);
});
