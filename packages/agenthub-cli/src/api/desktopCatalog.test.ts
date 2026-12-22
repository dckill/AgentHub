import { beforeEach, afterEach, it, vi, expect } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { mkdtemp, writeFile, mkdir, rm, appendFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseRpcRequest, parseRpcResponse } from '@artsum/agenthub-wire';
import { ApiMachineClient } from './apiMachine';

const native = '93a9705e-bc6a-406d-8dce-8acc014dedbd';
let dir: string;
const codex = { id: native, cwd: '/work', provider: 'codex' };
const claude = { ...codex, provider: 'claude' };
beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'agenthub-catalog-'));
    for (const key of ['AGENTHUB_HOME_DIR', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME']) vi.stubEnv(key, dir);
    await mkdir(join(dir, 'projects', 'p'), { recursive: true });
    await mkdir(join(dir, 'sessions'));
    await writeFile(
        join(dir, 'projects', 'p', native + '.jsonl'),
        JSON.stringify({
            type: 'assistant',
            cwd: '/work',
            sessionId: native,
            message: { role: 'assistant', content: 'claude response' },
        }) + '\n',
    );
    await writeFile(
        join(dir, 'sessions', 'x.jsonl'),
        JSON.stringify({
            type: 'response_item',
            payload: { role: 'assistant', type: 'message', content: [{ type: 'output_text', text: 'codex response' }] },
        }) + '\n',
    );
    await promisify(execFile)('sqlite3', [
        join(dir, 'state_5.sqlite'),
        `
 CREATE TABLE threads(id TEXT PRIMARY KEY,cwd TEXT,title TEXT,archived INTEGER,git_branch TEXT,preview TEXT,created_at_ms INTEGER,updated_at_ms INTEGER,recency_at_ms INTEGER,rollout_path TEXT);
 INSERT INTO threads VALUES('${native}','/work','Example',0,NULL,NULL,1,2,3,'sessions/x.jsonl');
 WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<210)
 INSERT INTO threads SELECT 'extra'||i,'/elsewhere','Example',0,NULL,NULL,1,2,5,'sessions/x.jsonl' FROM n;
 `,
    ]);
});
afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
});
function handlers() {
    const map = new Map<string, (input: unknown) => Promise<unknown>>();
    const claimDesktop = vi.fn(async () => ({ type: 'success' as const, sessionId: 'hub' }));
    ApiMachineClient.prototype.setRPCHandlers.call(
        {
            syncResumeSessionRpcRegistration: vi.fn(),
            machine: { id: 'pc' },
            rpcHandlerManager: { registerHandler: (name: string, fn: any) => map.set(name, fn) },
        } as any,
        { claimDesktop } as any,
    );
    return {
        claimDesktop,
        call: async (method: string, params: unknown) =>
            parseRpcResponse(method, await map.get(method)!(parseRpcRequest(method, params))) as any,
    };
}
it('discovers beyond the old limit, previews both providers and validates a changed transcript before launch', async () => {
    const { call, claimDesktop } = handlers();
    const request = { paths: ['/work'], limit: 1, paged: true };
    const first = await call('codex-list-official-threads', request);
    const second = await call('codex-list-official-threads', { ...request, cursor: first.nextCursor });
    expect([...first.threads, ...second.threads].map((t) => t.provider)).toEqual(['claude', 'codex']);
    const previous = await call('desktop-session-preview', codex);
    expect(previous.messages[0].text).toBe('codex response');
    expect((await call('desktop-session-preview', claude)).messages[0].text).toBe('claude response');
    expect(claimDesktop).not.toHaveBeenCalled();
    await appendFile(join(dir, 'sessions', 'x.jsonl'), '{}\n');
    expect(await call('desktop-session-claim', { ...codex, revision: previous.revision })).toMatchObject({
        errorMessage: 'DESKTOP_CHANGED',
    });
    expect(claimDesktop).not.toHaveBeenCalled();
    const fresh = await call('desktop-session-preview', codex);
    expect(await call('desktop-session-claim', { ...codex, revision: fresh.revision })).toMatchObject({
        sessionId: 'hub',
    });
    expect(claimDesktop).toHaveBeenCalledTimes(1);
    await expect(call('desktop-session-preview', { ...codex, cwd: '/other' })).rejects.toThrow();
});
it('isolates ignored ids and provider failures, including a missing database', async () => {
    const { call } = handlers();
    await call('codex-ignore-official-thread', { threadId: native });
    const request = { paths: ['/work'], paged: true };
    const page = await call('codex-list-official-threads', request);
    expect(page.threads.map((t: any) => t.provider)).toEqual(['claude']);
    await rm(join(dir, 'state_5.sqlite'));
    const partial = await call('codex-list-official-threads', request);
    expect(partial.failedProviders).toEqual(['codex']);
    expect(partial.threads).toHaveLength(1);
    const one = await call('codex-list-official-threads', { ...request, providers: ['claude'] });
    expect(one.failedProviders).toEqual([]);
});

it.skipIf(Number(process.versions.node.split('.')[0]) < 22)(
    'can use built-in SQLite when the executable is absent',
    async () => {
        const { call } = handlers();
        vi.stubEnv('PATH', '');
        const result = await call('desktop-session-preview', codex);
        expect(result.messages[0].text).toBe('codex response');
    },
);
it('keeps concurrent workbench operations from overwriting another provider', async () => {
    const { call } = handlers();
    await Promise.all(
        [native, 'claude:' + native].map((threadId) => call('codex-ignore-official-thread', { threadId })),
    );
    expect((await call('codex-list-ignored-official-threads', {})).threadIds.sort()).toEqual(
        [native, 'claude:' + native].sort(),
    );
    await call('codex-unignore-official-thread', { threadId: native });
    const visible = await call('codex-list-official-threads', { paths: ['/work'], paged: true });
    expect(visible.threads.map((t: any) => t.provider)).toEqual(['codex']);
});
