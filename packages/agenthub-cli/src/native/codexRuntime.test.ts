import { it, expect, vi } from 'vitest';
import { CodexRuntime } from './codexRuntime';

function setup() {
    const session = {
        updateMetadata: vi.fn(),
        updateAgentState: vi.fn(),
        rpcHandlerManager: { registerHandler: vi.fn(), unregisterHandler: vi.fn() },
    };
    const launch = vi.fn();
    const request = vi.fn(async (method: string, _params: unknown) => {
        if (method === 'thread/queue/list')
            return { data: [{ id: 'q', clientUserMessageId: 'm', input: [{ type: 'text', text: 'task' }] }] };
        if (method === 'thread/backgroundTerminals/list')
            return { data: [{ processId: 'p', itemId: 'it', command: 'sleep 10' }] };
        if (method === 'thread/goal/get') return { goal: { status: 'paused', tokenBudget: 100, tokensUsed: 5 } };
        return { data: [] };
    });
    const r = new CodexRuntime(() => session as never, launch, vi.fn());
    return { r, launch, request };
}

it('discovers optional APIs, checks exact targets and does not enqueue a second local copy', async () => {
    const { r, request, launch } = setup();
    await r.open('t', request);
    expect(r.state.capabilities).toContain('queue-add');
    expect(r.state.goal?.budget).toBe(100);
    await expect(r.action({ type: 'stop-terminal', id: 'p', itemId: 'stale' })).rejects.toThrow();
    await r.action({ type: 'stop-terminal', id: 'p', itemId: 'it' });
    expect(request).toHaveBeenCalledWith('thread/backgroundTerminals/terminate', { threadId: 't', processId: 'p' });
    await expect(r.action({ type: 'queue-order', ids: ['other'] })).rejects.toThrow();
    await r.action({ type: 'queue-add', messageId: 'm', text: 'task' });
    expect(request.mock.calls.some(([method]) => method === 'thread/queue/add')).toBe(false);
    await r.action({ type: 'queue-start', id: 'q' });
    expect(launch).toHaveBeenCalledTimes(1);
    r.close();
});

it('drops old capability responses on thread switch, and falls back on unsupported methods', async () => {
    const { r, request } = setup();
    const first = r.open('a', request);
    await r.open('b', async () => {
        throw new Error('unknown method');
    });
    await first;
    expect(r.state.capabilities).not.toContain('queue-add');
    expect(r.state.terminals).toBeUndefined();
    r.close();
});

it('keeps newer Goal events over in-flight reads and ignores late updates after clear', async () => {
    const { r, request } = setup();
    const opening = r.open('t', request);
    const goal = { status: 'active', tokensUsed: 9, tokenBudget: 200, updatedAt: 15 };
    r.event('thread/goal/updated', { threadId: 't', goal });
    await opening;
    expect(r.state.goal?.used).toBe(9);
    r.event('thread/goal/cleared', { threadId: 'other' });
    expect(r.state.goal?.budget).toBe(200);
    r.event('thread/goal/cleared', { threadId: 't' });
    r.event('thread/goal/updated', { threadId: 't', goal });
    expect(r.state.goal).toBeUndefined();
    r.close();
});

it('isolates drafts by item and validates only final reports', async () => {
    const { r, request } = setup();
    await r.open('t', request);
    await r.action({ type: 'configure', config: { report: 'tests' } });
    for (const id of ['a', 'b']) r.event('item/agentMessage/delta', { itemId: id, delta: id });
    r.event('item/completed', { item: { type: 'agentMessage', id: 'a', phase: 'commentary', text: 'partial' } });
    expect(r.state.draft).toEqual('b');
    const report = { summary: 'result', passed: true, findings: [] };
    const item = { type: 'agentMessage', id: 'b', phase: 'final_answer' };
    r.event('item/completed', { item: { ...item, text: JSON.stringify(report) } });
    expect(r.state.report).toEqual(report);
    expect(r.state.draft).toBeUndefined();
    r.event('item/completed', { item: { ...item, text: 'wrong' } });
    expect(r.state.report).toBeUndefined();
    r.close();
});

it('never resubmits an ambiguous queue operation, including after auto-consumption', async () => {
    const { r, request } = setup();
    await r.open('t', request);
    request.mockRejectedValueOnce(new Error('ack lost'));
    const a = { type: 'queue-add' as const, messageId: 'unique', text: 'go' };
    await expect(r.action(a)).rejects.toThrow('ack lost');
    expect(r.takeQueuedMessage('unique')).toBe(true);
    expect(r.takeQueuedMessage('unique')).toBe(false);
    await r.action(a);
    expect(request.mock.calls.filter(([name]) => name === 'thread/queue/add')).toHaveLength(1);
    r.close();
});

it('distinguishes explicit rejection, ambiguous outcome and a parameter conflict', async () => {
    const { r, request } = setup();
    await r.open('thread', request);
    const action = { type: 'queue-add', messageId: 'same-id', text: 'first' } as const;
    request.mockRejectedValueOnce(new Error('explicit reject (code=-32602)'));
    await expect(r.action(action)).rejects.toThrow();
    await expect(r.action(action)).rejects.toThrow();
    await expect(r.action({ ...action, text: 'different' })).rejects.toThrow();
    expect(request.mock.calls.filter(([method]) => method === 'thread/queue/add')).toHaveLength(1);
    expect(r.takeQueuedMessage(action.messageId)).toBe(false);
    r.close();
});

it('keeps the conversation usable with experimental queue and terminal controls disabled', async () => {
    vi.stubEnv('AGENTHUB_NATIVE_QUEUE', '0');
    vi.stubEnv('AGENTHUB_NATIVE_TERMINALS', '0');
    const { r, request } = setup();
    try {
        await r.open('t', request);
        expect(r.state.capabilities).not.toContain('queue-add');
        expect(r.state.capabilities).not.toContain('stop-terminal');
        expect(r.state.capabilities).toContain('goal');
        expect(request.mock.calls.map(([method]) => method)).not.toContain('thread/queue/list');
    } finally {
        r.close();
        vi.unstubAllEnvs();
    }
});

it('does not terminate a recycled process or a terminal after control transfer', async () => {
    const { r, request } = setup();
    await r.open('t', request);
    const stop = { type: 'stop-terminal', id: 'p', itemId: 'it' } as const;
    await expect(r.action(stop, async () => false)).rejects.toThrow();
    request.mockResolvedValueOnce({ data: [{ processId: 'p', itemId: 'other', command: 'new' }] } as never);
    await expect(r.action(stop)).rejects.toThrow();
    expect(request.mock.calls.map(([method]) => method)).not.toContain('thread/backgroundTerminals/terminate');
    r.close();
});

it('reuses a child thread for a new assignment and ignores late completion of the first', async () => {
    const { r, request } = setup();
    await r.open('t', request);
    const event = (id: string, status: string) =>
        r.event(status === 'running' ? 'item/started' : 'item/completed', {
            item: {
                type: 'collabAgentToolCall',
                tool: 'sendInput',
                id,
                receiverThreadIds: ['child'],
                agentsStates: { child: { status } },
            },
        });
    event('first', 'running');
    event('first', 'completed');
    event('second', 'running');
    event('first', 'completed');
    expect(r.state.tasks[0]).toMatchObject({ id: 'child', status: 'running', runId: 'second' });
    event('second', 'completed');
    expect(r.state.tasks[0].status).toBe('completed');
    r.close();
});

it('marks partial native task lists accurately', async () => {
    const { r, request } = setup();
    await r.open('t', request);
    r.event('item/started', {
        item: {
            type: 'collabAgentToolCall',
            id: 'batch',
            tool: 'spawnAgent',
            receiverThreadIds: Array.from({ length: 140 }, (_, i) => 'child' + i),
        },
    });
    expect(r.state.tasks.length).toBe(128);
    expect(r.state.notice).toContain('128');
    r.close();
});
