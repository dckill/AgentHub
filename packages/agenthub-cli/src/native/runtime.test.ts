import { expect, it, vi } from 'vitest';
import { Runtime, reduceTask, reportSchema } from './runtime';
import { NativeReportSchema } from '@artsum/agenthub-wire';

it('rejects stale runtime generations, concurrent actions and closed runtimes', async () => {
    let handle!: (request: unknown) => Promise<unknown>;
    const session = {
        rpcHandlerManager: {
            registerHandler: (_: string, fn: typeof handle) => (handle = fn),
            unregisterHandler: vi.fn(),
        },
        updateAgentState: vi.fn(),
    };
    let finish!: () => void;
    const run = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const r = new Runtime('claude', () => session as never);
    r.bind(['refresh'], run);
    const request = { generation: r.state.generation, action: { type: 'refresh' } };
    await expect(handle({ ...request, generation: 'other' })).rejects.toThrow();
    const active = handle(request);
    await expect(handle(request)).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(1);
    finish();
    await active;
    r.close();
    await expect(handle(request)).rejects.toThrow();
});

it('keeps a newer run active on a delayed notification and rejects resurrection', () => {
    const t = { id: 't', title: 'work', runId: 'b', status: 'running' } as const;
    expect(reduceTask([t], { ...t, status: 'completed', runId: 'a' })).toEqual([t]);
    const completed = reduceTask([t], { ...t, status: 'stopped' });
    expect(reduceTask(completed, t)).toEqual(completed);
});

it('validates reports independently from provider output', () => {
    expect(reportSchema('review').required).toContain('passed');
    expect(NativeReportSchema.safeParse({ summary: 'x', passed: 'true', findings: [] }).success).toBe(false);
});
