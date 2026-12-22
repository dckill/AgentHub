import { expect, it } from 'vitest';
import { AgentStateSchema, isSessionControlRpcMethod, isRpcMethodReplayProtected, parseRpcRequest } from './index';

it('keeps native control fenced and strict', () => {
    expect(isSessionControlRpcMethod('native-action')).toBe(true);
    expect(isRpcMethodReplayProtected('native-action')).toBe(true);
    const parse = (action: unknown) => parseRpcRequest('native-action', { generation: 'g', action });
    expect(parse({ type: 'refresh' })).toMatchObject({ generation: 'g' });
    for (const action of [
        { type: 'thread/delete' },
        { type: 'stop-task', id: '' },
        { type: 'queue-add', text: 'x' },
        { type: 'review', target: { type: 'shell' } },
        { type: 'refresh', method: 'exec' },
        { type: 'configure', maxBudgetUsd: -1 },
    ])
        expect(() => parse(action)).toThrow();
});

it('round trips encrypted runtime state and still accepts old records', () => {
    expect(AgentStateSchema.parse({})).toEqual({});
    const native = { generation: 'g', provider: 'claude', phase: 'idle', capabilities: ['refresh'], tasks: [] };
    expect(AgentStateSchema.parse({ native })).toEqual({ native });
});

it('keeps basic approvals if a future runner sends an unknown phase', async () => {
    const { AgentStateSchema } = await import('./sessionState');
    const data = {requests:{id:{tool:'read',arguments:{}}},native:{phase:'future'}};
    const parsed = AgentStateSchema.parse(data);
    expect(parsed.requests).toEqual(data.requests);
    expect(parsed.native).toBeUndefined();
});
