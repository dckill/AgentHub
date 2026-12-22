import { expect, it, vi } from 'vitest';
import { ClaudeRuntime } from './claudeRuntime';

function fixture() {
    const client = {
        rpcHandlerManager: { registerHandler: vi.fn(), unregisterHandler: vi.fn() },
        updateAgentState: vi.fn(),
        updateMetadata: vi.fn(),
    };
    const runtime = new ClaudeRuntime(() => client as never);
    const query = {
        stopTask: vi.fn(),
        backgroundTask: vi.fn().mockResolvedValue({ backgrounded: true }),
        initialize: vi.fn().mockResolvedValue({
            models: [{ value: 'one', displayName: 'One' }],
            agents: [{ name: 'Test' }],
            account: { token: 'secret' },
        }),
    };
    return { runtime, query, client };
}

it('tracks exact task runs separately from main result and discards stale stops', async () => {
    const { runtime: r, query: q } = fixture();
    await r.start(q as never);
    r.event({
        type: 'system',
        subtype: 'task_started',
        task_id: 'a',
        run_id: 'r1',
        tool_use_id: 'u',
        description: 'Test',
    });
    await r.action({ type: 'background', id: 'a', runId: 'r1' });
    expect(q.backgroundTask).toHaveBeenCalledWith('u');
    r.event({
        type: 'system',
        subtype: 'background_tasks_changed',
        tasks: [{ task_id: 'a', run_id: 'r2', description: 'new' }],
    });
    r.event({ type: 'system', subtype: 'task_notification', task_id: 'a', run_id: 'r1', status: 'completed' });
    r.event({ type: 'result' });
    expect(r.state.phase).toBe('idle');
    expect(r.state.tasks[0]).toMatchObject({ status: 'background', runId: 'r2' });
    await expect(r.action({ type: 'stop-task', id: 'a', runId: 'r1' })).rejects.toThrow();
    await r.action({ type: 'stop-task', id: 'a', runId: 'r2' });
    expect(q.stopTask).toHaveBeenCalledWith('a');
    r.event({ type: 'system', subtype: 'background_tasks_changed', tasks: [] });
    expect(r.state.tasks).toEqual([]);
    r.close();
});

it('retains only public catalog fields and accepts exact model and role names', async () => {
    const { runtime: r, query: q } = fixture();
    await r.start(q as never);
    expect(JSON.stringify(r.state)).not.toContain('secret');
    expect(r.state.agents).toEqual(['Test']);
    await expect(r.action({ type: 'configure', config: { agent: 'other' } })).rejects.toThrow();
    r.event({ type: 'system', subtype: 'session_state_changed', state: 'requires_action' });
    expect(r.state.phase).toBe('input');
    r.event({ type: 'system', subtype: 'session_writes_lost', error_code: 'ENOSPC' });
    expect(r.state.notice).toContain('ENOSPC');
    r.close();
});

it('withdraws only confirmed local IDs and preserves native queued inputs', async () => {
    const { client, query } = fixture();
    let ids = ['a', 'b'];
    const r = new ClaudeRuntime(() => client as never, {
        ids: () => ids,
        discard: (set) => {
            const old = ids.length;
            ids = ids.filter((id) => !set.has(id));
            return old - ids.length;
        },
    });
    const q = { ...query, interrupt: vi.fn(async () => ({ still_queued: ['cli-id'] })) };
    await r.start(q as never);
    r.input('cli-id', 'delivery');
    ids.push('new');
    await expect(r.action({ type: 'clear-pending', ids: ['a', 'b'] })).resolves.toEqual({ removedIds: ['a', 'b'] });
    expect(ids).toEqual(['new']);
    await r.interrupt();
    expect(r.state.delivery).toEqual({ id: 'delivery', status: 'queued' });
    expect(r.wasStopped()).toBe(false);
    r.close();
});

it('hides disabled background action on explicit rejection and preserves unrelated controls', async () => {
    const { runtime: r, query } = fixture();
    query.backgroundTask.mockRejectedValue(new Error('Background tasks are disabled in this session.'));
    await r.start({ ...query, binaryVersion: async () => ({ version: '2.1.346' }) } as never);
    r.event({ type: 'system', subtype: 'task_started', task_id: 'a', run_id: 'new', tool_use_id: 'tool' });
    await expect(r.action({ type: 'background', id: 'a', runId: 'new' })).rejects.toThrow();
    expect(r.state.capabilities).not.toContain('background');
    expect(r.state.capabilities).toContain('stop-task');
    r.close();
});

it('distinguishes selection, acknowledgement, actual model and fallback after rejection', async () => {
    const { runtime: r, query } = fixture();
    query.initialize.mockResolvedValue({ models: ['A', 'B', 'C'].map((value) => ({ value })) });
    const setModel = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('unavailable'));
    await r.start({ ...query, setModel } as never);
    r.event({ type: 'system', subtype: 'init', model: 'A' });
    expect(await r.changeModel('B')).toBe(true);
    expect(r.state).toMatchObject({ requestedModel: 'B', confirmedModel: 'B', model: 'A' });
    r.event({ type: 'assistant', message: { model: 'B' } });
    expect(await r.changeModel('C')).toBe(false);
    expect(r.state).toMatchObject({ requestedModel: 'C', confirmedModel: 'B', model: 'B' });
    expect(await r.changeModel('unknown')).toBe(false);
    expect(setModel).toHaveBeenCalledTimes(2);
    r.close();
});

it('treats run IDs as opaque and rejects stale stops even when the next ID sorts earlier', async () => {
    const { runtime: r, query: q } = fixture();
    await r.start(q as never);
    for (const run_id of ['r9', 'r10', 'r9'])
        r.event({ type: 'system', subtype: 'task_started', task_id: 'task', run_id } as any);
    r.event({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'task',
        run_id: 'r9',
        status: 'completed',
    } as any);
    expect(r.state.tasks[0]).toMatchObject({ runId: 'r10', status: 'running' });
    await expect(r.action({ type: 'stop-task', id: 'task', runId: 'r9' })).rejects.toThrow();
    expect(q.stopTask).not.toHaveBeenCalled();
    r.close();
});

it('does not resurrect a review source when a late result follows reset', async () => {
    const { runtime: r } = fixture();
    r.input('old');
    r.interaction('old-approval', 'approval');
    r.event({ type: 'conversation_reset' } as any);
    r.event({ type: 'result', subtype: 'success' } as any);
    expect(r.state.sourceTurnId).toBeUndefined();
    r.close();
});
