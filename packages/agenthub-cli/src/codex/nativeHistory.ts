import type { Thread, ThreadItem, ThreadTurn } from './codexAppServerTypes';

type Read = (method: string, params: unknown) => Promise<unknown>;

// Cursor repetition is a protocol failure. Never return an apparently complete prefix
// for a destructive decision such as where to cut a fork.
async function* pages<T>(read: Read, method: string, params: object) {
    const seen = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < 4096; page++) {
        const result = (await read(method, { ...params, ...(cursor ? { cursor } : {}) })) as {
            data: T[];
            nextCursor?: string | null;
        };
        if (!Array.isArray(result?.data)) throw new Error('Invalid Codex history page');
        yield result.data;
        if (result.nextCursor == null) return;
        cursor = result.nextCursor;
        if (typeof cursor !== 'string' || !cursor || seen.has(cursor))
            throw new Error('Codex history cursor did not advance');
        seen.add(cursor);
    }
    throw new Error('Codex history page limit reached');
}

export async function nativeHistory(
    read: Read,
    threadId: string,
    targetTurnId?: string,
    throughTurnId?: string,
): Promise<Thread> {
    const meta = (await read('thread/read', { threadId, includeTurns: false })) as { thread: Thread };
    if (meta?.thread?.id !== threadId) throw new Error('Wrong Codex history thread');
    if (meta.thread.historyMode !== 'paginated') {
        if (meta.thread.turns?.length) return meta.thread;
        const legacy = (await read('thread/read', { threadId, includeTurns: true })) as { thread: Thread };
        if (legacy?.thread?.id !== threadId) throw new Error('Wrong Codex history thread');
        return legacy.thread;
    }
    const turns = new Map<string, ThreadTurn>();
    for await (const page of pages<ThreadTurn>(read, 'thread/turns/list', {
        threadId,
        sortDirection: 'desc',
        itemsView: 'full',
        limit: 32,
    })) {
        for (const turn of page) {
            if (!turn.id) throw new Error('Invalid Codex turn');
            if (turns.has(turn.id) || (targetTurnId && turn.id !== targetTurnId)) continue;
            if (turn.itemsView === 'full' && Array.isArray(turn.items)) {
                turns.set(turn.id, turn);
            } else {
                const items = new Map<string, ThreadItem>();
                for await (const entries of pages<{ turnId: string; item: ThreadItem }>(read, 'thread/items/list', {
                    threadId,
                    turnId: turn.id,
                    sortDirection: 'asc',
                    limit: 100,
                })) {
                    for (const entry of entries) {
                        if (entry.turnId !== turn.id || !entry.item?.id)
                            throw new Error('Unexpected Codex history item');
                        items.set(entry.item.id, entry.item);
                    }
                }
                turns.set(turn.id, { ...turn, itemsView: 'full', items: [...items.values()] });
            }
        }
        if ((targetTurnId && turns.has(targetTurnId)) || (throughTurnId && turns.has(throughTurnId))) break;
    }
    return { ...meta.thread, turns: [...turns.values()].reverse() };
}
