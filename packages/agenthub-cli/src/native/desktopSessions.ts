import { open, realpath } from 'node:fs/promises';
import { isAbsolute, relative } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { RpcRequestFor, RpcResponseFor, RpcOfficialThread } from '@artsum/agenthub-wire';

type Preview = RpcResponseFor<'desktop-session-preview'>;
type Target = RpcRequestFor<'desktop-session-preview'>;
type Page = RpcResponseFor<'codex-list-official-threads'>;
export type DiscoveryOptions = {
    paths?: string[];
    id?: string;
    strict?: boolean;
    found?: (path: string, root: string) => void;
};

export function desktopPath(path: string) {
    if (/^[a-z]:[\\/]|^\\\\/i.test(path)) return path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    return path.replace(/\/+$/, '') || '/';
}

export function desktopScope(paths: string[] | undefined, cwd: string) {
    return !paths?.length || paths.some((p) => desktopPath(p) === desktopPath(cwd));
}

// Files come exclusively from the native catalog. The caller can never supply a transcript path.
export async function readDesktopText(target: Target, path: string, root: string): Promise<Preview> {
    const file = await realpath(path);
    const rel = relative(await realpath(root), file);
    if (rel.startsWith('..') || isAbsolute(rel) || !file.endsWith('.jsonl')) throw new Error('Invalid desktop source');
    const handle = await open(file, 'r');
    try {
        const before = await handle.stat();
        if (!before.isFile()) throw new Error('Missing desktop file');
        const length = Math.min(before.size, 1024 * 1024);
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle.read(buffer, 0, length, before.size - length);
        const after = await handle.stat();
        if (bytesRead !== length || before.size !== after.size || before.mtimeMs !== after.mtimeMs)
            throw new Error('Desktop session changed');
        const lines = buffer.toString('utf8').split('\n');
        let truncated = before.size > length;
        if (truncated) lines.shift();
        const messages: Preview['messages'] = [];
        const events: Preview['messages'] = [];
        let busy = false;
        for (const line of lines) {
            if (!line.trim()) continue;
            let row;
            try {
                row = JSON.parse(line);
            } catch {
                truncated = true;
                continue;
            }
            if (!row || typeof row !== 'object') continue;
            const codex = target.provider === 'codex';
            if (codex && row.type === 'session_meta' && row.payload?.id && row.payload.id !== target.id)
                throw new Error('Desktop session mismatch');
            if (!codex && row.sessionId && row.sessionId !== target.id) continue;
            if (codex && row.type === 'event_msg') {
                const kind = row.payload?.type;
                if (kind === 'task_started') busy = true;
                if ((kind === 'agent_message' || kind === 'user_message') && typeof row.payload.message === 'string') {
                    events.push({
                        role: kind === 'user_message' ? 'user' : 'assistant',
                        text: row.payload.message.slice(0, 4000),
                    });
                    if (events.length > 40) {
                        events.shift();
                        truncated = true;
                    }
                }
                if (kind === 'task_complete' || kind === 'turn_aborted') busy = false;
            }
            if (
                codex
                    ? row.type !== 'response_item' || row.payload?.type !== 'message'
                    : !['user', 'assistant'].includes(row.type) || row.isMeta || row.isSidechain
            )
                continue;
            const message = codex ? row.payload : row.message;
            const role = message?.role;
            if (role !== 'assistant' && role !== 'user') continue;
            if (!codex) busy = role === 'user' || message.stop_reason === 'tool_use';
            const text =
                typeof message.content === 'string'
                    ? message.content
                    : Array.isArray(message.content)
                      ? message.content
                            .filter(
                                (part: any) =>
                                    ['text', 'input_text', 'output_text'].includes(part?.type) &&
                                    typeof part.text === 'string',
                            )
                            .map((part: any) => part.text)
                            .join('\n')
                      : '';
            if (!text.trim()) continue;
            if (text.length > 4000) truncated = true;
            messages.push({ role, text: text.slice(0, 4000) });
            if (messages.length > 40) {
                messages.shift();
                truncated = true;
            }
        }
        return {
            revision: [before.dev, before.ino, before.size, before.mtimeMs, before.ctimeMs].join('-'),
            messages: messages.length ? messages : events,
            truncated,
            busy: busy && Date.now() - before.mtimeMs < 120000,
        };
    } finally {
        await handle.close();
    }
}

// Store a bounded snapshot per machine RPC client. Pages never mix two directory scans.
export function createDesktopPages() {
    const pages = new Map<
        string,
        {
            rows: RpcOfficialThread[];
            at: number;
            expires: number;
            scope: string;
            failed: NonNullable<Page['failedProviders']>;
        }
    >();
    return (
        request: RpcRequestFor<'codex-list-official-threads'>,
        rows: RpcOfficialThread[],
        failed: NonNullable<Page['failedProviders']> = [],
    ): Page => {
        const scope = JSON.stringify([request.paths, request.providers]);
        const now = Date.now();
        for (const [key, page] of pages) if (page.expires <= now) pages.delete(key);
        const page = request.cursor ? pages.get(request.cursor) : { rows, at: 0, expires: now + 90000, scope, failed };
        if (!page || page.scope !== scope) throw new Error('Desktop catalog expired. Refresh the list.');
        const threads = page.rows.slice(page.at, page.at + Math.min(100, request.limit ?? 50));
        const next = page.at + threads.length;
        const result: Page = { type: 'success', threads, failedProviders: page.failed };
        if (request.cursor) pages.delete(request.cursor);
        if (next < page.rows.length) {
            const cursor = randomUUID();
            if (pages.size >= 8) pages.delete(pages.keys().next().value!);
            pages.set(cursor, { ...page, at: next });
            result.nextCursor = cursor;
        }
        return result;
    };
}

// The existing local session journal is the durable link. Don't create a second
// identity store or revive a side chat from an unrelated working directory.
export function findDesktopBinding<
    T extends {
        savedAt: number;
        metadata: {
            machineId?: string;
            path?: string;
            isSideChat?: boolean;
            codexThreadId?: string;
            claudeSessionId?: string;
            flavor?: string | null;
        };
    },
>(history: Record<string, T>, machineId: string, target: Target) {
    return Object.entries(history)
        .filter(([, item]) => {
            const m = item.metadata;
            return (
                m?.machineId === machineId &&
                m.path &&
                desktopPath(m.path) === desktopPath(target.cwd) &&
                !m.isSideChat &&
                (!m.flavor || m.flavor === target.provider) &&
                (target.provider === 'codex' ? m.codexThreadId : m.claudeSessionId) === target.id
            );
        })
        .sort(([, a], [, b]) => b.savedAt - a.savedAt)[0];
}

// A provider launch can be shared, but a first-send grant belongs to one phone.
// Hold it across the activation and control handshake, even when the reply is lost.
export function createDesktopClaimGate(now = Date.now) {
    const grants = new Map<string, number>();
    return async (
        target: RpcRequestFor<'desktop-session-claim'>,
        inspect: () => Promise<Preview>,
        claim: () => Promise<RpcResponseFor<'desktop-session-claim'>>,
    ): Promise<RpcResponseFor<'desktop-session-claim'>> => {
        const key = JSON.stringify([target.provider, target.id]);
        for (const [id, expires] of grants) if (expires <= now()) grants.delete(id);
        if (grants.has(key)) return { type: 'error', errorMessage: 'DESKTOP_BUSY' };
        grants.set(key, Infinity);
        let launched = false;
        try {
            const snapshot = await inspect();
            if (snapshot.revision !== target.revision) return { type: 'error', errorMessage: 'DESKTOP_CHANGED' };
            if (snapshot.busy) return { type: 'error', errorMessage: 'DESKTOP_BUSY' };
            launched = true;
            const result = await claim();
            launched = result.type === 'success';
            return result;
        } finally {
            if (launched) grants.set(key, now() + 30000);
            else grants.delete(key);
        }
    };
}
