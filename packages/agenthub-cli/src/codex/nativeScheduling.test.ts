import { expect, it, vi } from 'vitest';
import { routeCodexUserMessage } from './routeCodexUserMessage';
import { steerCodexActiveTurn } from './codexSteerActiveTurn';
import { parseCodexTransportLine } from './codexTransportMessage';
import { handleCodexRawNotification } from './codexRawNotificationHandler';
import { forkCodexThread } from './codexThreadFork';

it('preserves string request ids', () => {
    expect(parseCodexTransportLine('{"id":"42","method":"item/permissions/requestApproval"}')).toMatchObject({
        kind: 'server-request',
        id: '42',
    });
});

it('never requeues an accepted message after loss of its receipt', async () => {
    const push = vi.fn();
    const status = await routeCodexUserMessage({
        client: {
            hasSteerableActiveTurn: () => true,
            steerActiveTurn: (prompt) =>
                steerCodexActiveTurn({
                    threadId: 't',
                    turnId: 'a',
                    hasPendingTurn: true,
                    prompt,
                    request: async () => {
                        throw new Error('turn/steer timed out after 30000ms');
                    },
                }),
        },
        queue: { push },
        mode: {},
        text: 'test',
    });
    expect(push).not.toHaveBeenCalled();
    expect(status).toBe('unconfirmed');
});

it.each([
    ['thread/status/changed', { threadId: 'other', status: { type: 'idle' } }],
    ['item/completed', { turnId: 'other', item: { type: 'agentMessage', id: 'i', text: 'x', phase: 'final_answer' } }],
] as const)('does not invent a successful turn from %s', (method, params) => {
    const emitRawTurnCompletion = vi.fn();
    handleCodexRawNotification({
        method,
        params,
        getTurnId: () => 'active',
        getProtocol: () => 'raw',
        setProtocol: vi.fn(),
        hasPendingTurn: () => true,
        emitRawTurnCompletion,
        markPendingTurnStarted: vi.fn(),
        setTurnId: vi.fn(),
        emit: vi.fn(),
        rawFileChangesByItemId: new Map(),
    });
    expect(emitRawTurnCompletion).not.toHaveBeenCalled();
});

it('checks cut before writing, then forks only the previous completed turn', async () => {
    const prior = { id: 'a', status: 'completed', items: [] };
    const client = {
        readThread: vi
            .fn()
            .mockResolvedValue({
                thread: {
                    id: 'src',
                    historyMode: 'paginated',
                    turns: [
                        prior,
                        {
                            id: 'b',
                            status: 'completed',
                            items: [{ id: 'q', type: 'userMessage', content: [{ type: 'text', text: ' question ' }] }],
                        },
                    ],
                },
            }),
        forkThread: vi.fn().mockResolvedValue({ threadId: 'fork', thread: { id: 'fork', turns: [prior] } }),
        rollbackThread: vi.fn(),
        injectItems: vi.fn(),
    };
    await expect(forkCodexThread(client, { threadId: 'src', cutAfterItemId: 'missing' })).rejects.toThrow();
    expect(client.forkThread).not.toHaveBeenCalled();
    await forkCodexThread(client, { threadId: 'src', cutAfterItemId: 'q' });
    expect(client.forkThread).toHaveBeenCalledWith({ threadId: 'src', lastTurnId: 'a' });
    expect(client.rollbackThread).not.toHaveBeenCalled();
    expect(client.injectItems.mock.calls[0][0].items[0].content[0].text).toBe(' question ');
});

import { nativeHistory } from './nativeHistory';

it('hydrates paginated turns in order and ignores overlapping items', async () => {
    const request = vi
        .fn()
        .mockResolvedValueOnce({ thread: { id: 't', historyMode: 'paginated' } })
        .mockResolvedValueOnce({ data: [{ id: 'b', itemsView: 'summary' }], nextCursor: 'older' })
        .mockResolvedValueOnce({ data: [{ turnId: 'b', item: { id: '1' } }], nextCursor: 'more' })
        .mockResolvedValueOnce({
            data: [
                { turnId: 'b', item: { id: '1' } },
                { turnId: 'b', item: { id: '2' } },
            ],
        })
        .mockResolvedValueOnce({ data: [{ id: 'b' }, { id: 'a', itemsView: 'full', items: [] }] });
    const thread = await nativeHistory(request, 't');
    expect(thread.turns?.map((t) => t.id)).toEqual(['a', 'b']);
    expect(thread.turns?.[1].items.map((i) => i.id)).toEqual(['1', '2']);
});

it('fails on a repeating history cursor', async () => {
    const request = vi
        .fn()
        .mockResolvedValueOnce({ thread: { id: 't', historyMode: 'paginated' } })
        .mockResolvedValue({ data: [], nextCursor: 'again' });
    await expect(nativeHistory(request, 't')).rejects.toThrow(/cursor/);
});

it('starts a fresh thread for the first prompt and refuses unknown rollback support', async () => {
    const turn = {
        id: 'a',
        status: 'completed',
        items: [{ id: 'q', type: 'userMessage', content: [{ type: 'text', text: 'first' }] }],
    };
    const client = {
        readThread: vi
            .fn()
            .mockResolvedValueOnce({ thread: { id: 'src', historyMode: 'paginated', turns: [turn] } })
            .mockResolvedValueOnce({ thread: { id: 'src', turns: [turn] } }),
        startThread: vi.fn().mockResolvedValue({ threadId: 'new' }),
        rollbackThread: vi.fn(),
        forkThread: vi.fn(),
        injectItems: vi.fn(),
    };
    await forkCodexThread(client, { threadId: 'src', cutAfterItemId: 'q' });
    expect(client.injectItems.mock.calls[0][0].threadId).toBe('new');
    await expect(forkCodexThread(client, { threadId: 'src', cutAfterItemId: 'q' })).rejects.toThrow();
    expect(client.forkThread).not.toHaveBeenCalled();
    expect(client.rollbackThread).not.toHaveBeenCalled();
});

it.each(['image', 'steer', 'failed'])('rejects lossy %s prompt cuts before writing', async (kind) => {
    const prompt = {
        id: 'q',
        type: 'userMessage',
        content: [{ type: 'text', text: 'x' }, ...(kind === 'image' ? [{ type: 'image' }] : [])],
    };
    const turn = {
        id: 'a',
        status: kind === 'failed' ? 'failed' : 'completed',
        items: [prompt, ...(kind === 'steer' ? [{ ...prompt, id: 'q2' }] : [])],
    };
    const client = {
        readThread: vi.fn().mockResolvedValue({ thread: { id: 'src', historyMode: 'paginated', turns: [turn] } }),
        startThread: vi.fn(),
        rollbackThread: vi.fn(),
        forkThread: vi.fn().mockResolvedValue({ threadId: 'copy', thread: { id: 'copy', turns: [turn] } }),
        injectItems: vi.fn(),
    };
    await expect(forkCodexThread(client, { threadId: 'src', cutAfterItemId: 'q' })).rejects.toThrow();
    expect(client.forkThread).not.toHaveBeenCalled();
    expect(client.startThread).not.toHaveBeenCalled();
    if (kind !== 'failed') {
        await forkCodexThread(client, { threadId: 'src', cutAfterItemId: 'q', includeAnswer: true });
        expect(client.forkThread.mock.calls[0][0].lastTurnId).toBe('a');
    }
    expect(client.injectItems).not.toHaveBeenCalled();
});
