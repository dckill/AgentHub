import type { Thread, ThreadItem, ThreadTurn } from './codexAppServerTypes';

export type CodexRewindPoint = {
    itemId: string;
    text: string;
    timestamp: number;
};

export type CodexForkResult = {
    type: 'success';
    newCodexThreadId: string;
};

type CodexForkClient = {
    supportsRollback?: boolean;
    readThread: (opts: { threadId: string }) => Promise<{thread: Thread}>;
    startThread?: (opts: {cwd?: string; model?: string}) => Promise<{threadId: string}>;
    forkThread: (opts: {
        lastTurnId?: string;
        threadId: string;
        cwd?: string;
        model?: string;
        approvalPolicy?: any;
        sandbox?: any;
        mcpServers?: Record<string, unknown>;
    }) => Promise<{ threadId: string; thread: Thread }>;
    rollbackThread: (opts: { threadId: string; numTurns: number }) => Promise<{ thread: Thread }>;
    injectItems: (opts: { threadId: string; items: unknown[] }) => Promise<unknown>;
};

export class CodexForkRewindPointNotFoundError extends Error {
    constructor(public readonly itemId: string, public readonly threadId: string) {
        super(`Codex rewind point ${itemId} not found in thread ${threadId}`);
        this.name = 'CodexForkRewindPointNotFoundError';
    }
}

function textFromUserItem(item: ThreadItem): string | null {
    if (item.type !== 'userMessage') {
        return null;
    }
    const content = (item as { content?: unknown }).content;
    if (!Array.isArray(content)) {
        return null;
    }
    const textParts = content
        .filter((part): part is { type: 'text'; text: string } => (
            Boolean(part)
            && typeof part === 'object'
            && (part as { type?: unknown }).type === 'text'
            && typeof (part as { text?: unknown }).text === 'string'
        ))
        .map((part) => part.text)
        .join('\n')
        .trim();
    return textParts.length > 0 ? textParts : null;
}

function timestampFromTurn(turn: ThreadTurn): number {
    const seconds = turn.startedAt ?? turn.completedAt;
    return typeof seconds === 'number' && Number.isFinite(seconds)
        ? seconds * 1000
        : Date.now();
}

export function listCodexRewindPoints(thread: Pick<Thread, 'turns'>): CodexRewindPoint[] {
    const points: CodexRewindPoint[] = [];
    for (const turn of thread.turns ?? []) {
        for (const item of turn.items ?? []) {
            const text = textFromUserItem(item);
            if (!text) {
                continue;
            }
            points.push({
                itemId: item.id,
                text,
                timestamp: timestampFromTurn(turn),
            });
        }
    }
    return points;
}

function findCutTurn(thread: Thread, itemId: string): { index: number; text: string } | null {
    const turns = thread.turns ?? [];
    for (let index = 0; index < turns.length; index++) {
        const turn = turns[index];
        const item = (turn.items ?? []).find((candidate) => candidate.id === itemId);
        if (!item) {
            continue;
        }
        const text = textFromUserItem(item);
        if (text) {
            return { index, text };
        }
    }
    return null;
}

export async function forkCodexThread(
    client: CodexForkClient,
    opts: {
        threadId: string;
        cwd?: string;
        cutAfterItemId?: string;
        includeAnswer?: boolean;
        model?: string;
        approvalPolicy?: any;
        sandbox?: any;
        mcpServers?: Record<string, unknown>;
    },
): Promise<CodexForkResult> {
    const source = opts.cutAfterItemId ? (await client.readThread({ threadId: opts.threadId })).thread : undefined;
    const cut = source && opts.cutAfterItemId ? findCutTurn(source, opts.cutAfterItemId) : null;
    const turn = cut ? source?.turns?.[cut.index] : undefined;
    const modern = source?.historyMode === 'paginated' || source?.historyMode === 'legacy';
    let content: {type: 'input_text'; text: string}[] = [];
    if (opts.cutAfterItemId) {
        if (!source || source.id !== opts.threadId || !turn || !cut) {
            throw new CodexForkRewindPointNotFoundError(opts.cutAfterItemId, opts.threadId);
        }
        const prompts = turn.items.filter(item => item.type === 'userMessage');
        const parts = prompts[0] && 'content' in prompts[0] ? prompts[0].content : undefined;
        if (!modern && !client.supportsRollback) throw new Error('无法确认当前版本支持指定切点，请使用完整分叉。');
        if (opts.includeAnswer) {
            if (!modern || turn.status !== 'completed') throw new Error('当前轮不可分叉。');
            const copy = await client.forkThread({threadId:opts.threadId, cwd:opts.cwd, lastTurnId:turn.id});
            if (!copy.threadId || copy.threadId === opts.threadId || copy.thread.id !== copy.threadId) throw new Error('Invalid Codex fork target');
            const turns = copy.thread.turns?.length ? copy.thread.turns : (await client.readThread({threadId:copy.threadId})).thread.turns;
            if (turns?.length !== cut.index + 1 || turns.at(-1)?.id !== turn.id) throw new Error('Unexpected fork boundary');
            return {type:'success',newCodexThreadId:copy.threadId};
        }
        if (prompts.length !== 1 || !Array.isArray(parts) || !parts.length ||
            parts.some(part => part.type !== 'text' || typeof part.text !== 'string' || part.text_elements?.length)
            || ((modern || turn.status) && turn.status !== 'completed')) {
            throw new Error('该轮包含附件、连续追问或未正常完成，无法无损截取。请尝试包含整轮回答或使用完整分叉。');
        }
        content = parts.map(part => ({type:'input_text',text:part.text}));
    }
    const previous = cut ? source?.turns?.[cut.index - 1] : undefined;
    const { cutAfterItemId, threadId, includeAnswer: _includeAnswer, ...settings } = opts;
    if (modern && cut && !previous) {
        // No prior turn exists. Start empty rather than transiently copying future history.
        if (!client.startThread) throw new Error('Cannot safely fork the first prompt');
        const fresh = await client.startThread({ ...settings, cwd: opts.cwd ?? source?.cwd });
        if (!fresh.threadId || fresh.threadId === threadId) throw new Error('Invalid Codex fork target');
        await client.injectItems({threadId:fresh.threadId,items:[{type:'message',role:'user',content}]});
        return {type:'success',newCodexThreadId:fresh.threadId};
    }
    if (modern && previous && (!previous.id || previous.status !== 'completed')) throw new Error('Invalid prior turn');
    const forked = await client.forkThread({
        threadId, ...settings, ...(modern && previous ? {lastTurnId:previous.id} : {}),
    });
    if (!forked.threadId || forked.threadId === threadId || forked.thread.id !== forked.threadId) {
        throw new Error('Invalid Codex fork target');
    }
    if (cut && cutAfterItemId) {
        if (modern) {
            const turns = forked.thread.turns?.length ? forked.thread.turns :
                (await client.readThread({threadId:forked.threadId})).thread.turns;
            if (!turns || turns.length !== cut.index || turns.at(-1)?.id !== previous?.id) {
                throw new Error('Codex did not confirm the requested fork boundary');
            }
        } else {
            const forkCut = findCutTurn(forked.thread, cutAfterItemId);
            if (!forkCut || forkCut.index !== cut.index || forkCut.text !== cut.text) throw new Error('Codex fork history changed');
            const {thread} = await client.rollbackThread({ threadId: forked.threadId, numTurns: forked.thread.turns!.length - cut.index });
            if (thread.id !== forked.threadId || thread.turns?.length !== cut.index) throw new Error('Rollback boundary unconfirmed');
        }
        await client.injectItems({
            threadId: forked.threadId,
            items: [{
                type: 'message',
                role: 'user',
                content,
            }],
        });
    }

    return {
        type: 'success',
        newCodexThreadId: forked.threadId,
    };
}
