import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import type { NativeRead } from './codexRuntime';

type Row = { id: string; cwd: string; archived: boolean };
const thread = z.object({
    id: z.string(),
    cwd: z.string(),
    parentThreadId: z.string().nullable().optional(),
    source: z.unknown().optional(),
    forkedFromId: z.string().nullable().optional(),
});

// Observations only. Never introduce an unverified path, infer a write lock,
// unarchive a session or replace a local discovery record.
export async function codexDirectory(read: NativeRead) {
    const page = z.object({ data: z.array(thread), nextCursor: z.string().nullish() });
    const result = new Map<string, z.infer<typeof thread>>();
    const seen = new Set<string>();
    let cursor: string | undefined;
    do {
        const rows = page.parse(await read('thread/list', { archived: false, cursor, limit: 100 }));
        for (const row of rows.data) result.set(row.id, row);
        cursor = rows.nextCursor ?? undefined;
        if (cursor && seen.has(cursor)) throw new Error('Repeated thread cursor');
        if (cursor) seen.add(cursor);
    } while (cursor && seen.size < 4 && result.size < 200);
    return result;
}

type Sdk = {
    listSessions(opts: { limit: number }): Promise<Array<{ sessionId: string; cwd?: string }>>;
    listSubagents(id: string, opts: { dir: string }): Promise<string[]>;
    getSessionMessages(id: string, opts: { dir: string; limit: number }): Promise<{ uuid: string }[]>;
    getSubagentMessages(id: string, agent: string, opts: { dir: string; limit: number }): Promise<unknown[]>;
};

export async function localClaudeSdk(): Promise<Sdk | undefined> {
    // Configured by the daemon operator, never derived from the workspace,
    // session metadata, managed provider environment or RPC payload.
    const root = process.env.AGENTHUB_CLAUDE_SDK_DIR;
    if (!root || !isAbsolute(root)) return;
    const url = pathToFileURL(join(root, 'node_modules', '@anthropic-ai', 'claude-agent-sdk', 'sdk.mjs')).href;
    return import(url).catch(() => undefined);
}

export async function compareCatalog<T extends Row, U extends Row>(
    codex: T[],
    claude: U[],
    read: () => ReturnType<typeof codexDirectory>,
    sdk?: Sdk,
) {
    const [threads, sessions] = await Promise.all([
        read().catch(() => undefined),
        sdk?.listSessions({ limit: 200 }).catch(() => undefined),
    ]);
    const paths = new Map(sessions?.map((row) => [row.sessionId, row.cwd]));
    return [
        ...codex.map((row) => {
            const other = threads?.get(row.id);
            if (!other) return row;
            const source =
                typeof other.source === 'string'
                    ? other.source
                    : other.source && typeof other.source === 'object' && 'subAgent' in other.source
                      ? 'subAgent'
                      : 'other';
            return {
                ...row,
                nativeMatch: !row.archived && resolve(row.cwd) === resolve(other.cwd),
                nativeSource: source,
                nativeParent: other.parentThreadId ?? other.forkedFromId ?? undefined,
            };
        }),
        ...claude.map((row) => {
            const path = paths.get(row.id);
            return path ? { ...row, nativeMatch: resolve(path) === resolve(row.cwd) } : row;
        }),
    ];
}

export async function inspectClaudeHistory(sdk: Sdk, id: string, dir: string, points: { uuid: string }[]) {
    const opts = { dir, limit: 500 };
    const [messages, agents] = await Promise.all([sdk.getSessionMessages(id, opts), sdk.listSubagents(id, { dir })]);
    const ids = new Set(messages.map((m) => m.uuid));
    const results = await Promise.allSettled(
        agents.slice(0, 8).map((agent) => sdk.getSubagentMessages(id, agent, { dir, limit: 1 })),
    );
    return {
        matched: points.filter((row) => ids.has(row.uuid)).length,
        agents: agents.length,
        sampled: results.filter((r) => r.status === 'fulfilled' && r.value.length > 0).length,
    };
}
