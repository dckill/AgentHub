import { expect, it, vi } from 'vitest';
import { ClaudeRuntime } from './claudeRuntime';
import { runReview } from './delegation';

vi.mock('./delegation', () => ({ reviewAvailable: async () => true, runReview: vi.fn() }));

async function ready() {
    const client = {
        sessionId: 'parent',
        rpcHandlerManager: { registerHandler: vi.fn(), unregisterHandler: vi.fn() },
        updateAgentState: vi.fn(),
        updateMetadata: vi.fn(),
        getMetadata: () => ({ machineId: 'machine', path: '/repo' }),
        sendSessionEvent: vi.fn(),
    };
    const r = new ClaudeRuntime(() => client as never);
    await r.start({ initialize: async () => ({}) } as never);
    r.input('turn');
    r.event({ type: 'result', subtype: 'success' });
    const action = {
        type: 'delegate' as const,
        expectedDigest: 'b'.repeat(64),
        sourceTurnId: 'turn',
        baseCommit: 'aaaaaaa',
        summary: 'delivery',
    };
    vi.mocked(runReview).mockReset();
    return { r, client, action };
}

const result = {
    baseCommit: 'a'.repeat(40),
    digest: 'b'.repeat(64),
    report: { summary: 'Review', findings: ['finding'], passed: false },
    invalid: undefined,
};

it('records provenance, accepts only the latest successful turn and does not rerun a finished review', async () => {
    const { r, client, action } = await ready();
    vi.mocked(runReview).mockResolvedValueOnce(result);
    await expect(r.action({ ...action, sourceTurnId: 'expired' })).rejects.toThrow();
    await r.action(action);
    await vi.waitFor(() => expect(r.state.delegation?.status).toBe('completed'));
    await r.action(action);
    await expect(r.action({ ...action, summary: 'different' })).rejects.toThrow();
    await expect(r.action({ type: 'stop-review', id: r.state.delegation!.taskId })).rejects.toThrow();
    expect(runReview).toHaveBeenCalledTimes(1);
    expect(r.state.delegation).toMatchObject({
        sourceTurnId: 'turn',
        machineId: 'machine',
        parentSessionId: 'parent',
        digest: result.digest,
        report: result.report,
    });
    expect(client.sendSessionEvent).toHaveBeenCalledTimes(1);
    expect(client.sendSessionEvent.mock.calls[0][0].message).toContain('finding');
    r.close();
});

it.each(['stop', 'reset', 'close'])('discards a late review result on %s', async (mode) => {
    const { r, client, action } = await ready();
    let finish!: (value: typeof result) => void;
    vi.mocked(runReview).mockImplementationOnce(
        () =>
            new Promise((resolve) => {
                finish = resolve;
            }),
    );
    await r.action(action);
    const id = r.state.delegation!.taskId;
    await r.action(action);
    expect(runReview).toHaveBeenCalledTimes(1);
    await expect(r.action({ type: 'stop-review', id: 'expired' })).rejects.toThrow();
    if (mode === 'stop') await r.action({ type: 'stop-review', id });
    if (mode === 'reset') r.event({ type: 'conversation_reset' });
    if (mode === 'close') r.close();
    expect(vi.mocked(runReview).mock.calls[0][0].signal.aborted).toBe(true);
    finish(result);
    await new Promise((resolve) => setImmediate(resolve));
    expect(client.sendSessionEvent).not.toHaveBeenCalled();
    expect(r.state.delegation?.status).toBe(mode === 'stop' ? 'stopped' : mode === 'close' ? 'lost' : undefined);
    r.close();
});

it('keeps a failed review queryable and rejects a retry with the same signature', async () => {
    const { r, action } = await ready();
    vi.mocked(runReview).mockRejectedValueOnce(new Error('offline'));
    await r.action(action);
    await vi.waitFor(() => expect(r.state.delegation?.status).toBe('failed'));
    await expect(r.action(action)).rejects.toThrow();
    expect(runReview).toHaveBeenCalledTimes(1);
    r.close();
});
