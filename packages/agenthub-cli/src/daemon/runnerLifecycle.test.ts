import { expect, it, vi } from 'vitest';
import { createRunnerLifecycle, createHeartbeatTask } from './runnerLifecycle';
import type { TrackedSession } from './types';

function fixture() {
    const live = new Map<number, TrackedSession>();
    const finished = new Map<string, TrackedSession>();
    const archive = vi.fn(async (_id: string, _runner: TrackedSession) => {});
    const lifecycle = createRunnerLifecycle({ live, finished, archive, onError: vi.fn() });
    return { live, finished, archive, lifecycle };
}

it('fails a launch that exits before registration and ignores stale callbacks for a reused PID', async () => {
    const { lifecycle, live, archive } = fixture();
    const runner = { pid: 42, startedBy: 'daemon' };
    live.set(42, runner);
    const result = lifecycle.waitForRegistration(runner, 1000);
    lifecycle.exit(runner, 'process exited with code 1');
    expect(await result).toMatchObject({ type: 'error', errorMessage: expect.stringContaining('code 1') });
    const newer = { ...runner, lifecycleState: 'running' as const, agentHubSessionId: 'new' };
    live.set(42, newer);
    lifecycle.exit(runner);
    expect(live.get(42)).toBe(newer);
    expect(archive).not.toHaveBeenCalled();
});

it('gives live and registering runners precedence over a previous terminal record', async () => {
    const { lifecycle, live } = fixture();
    const runner = { pid: 2, startedBy: 'daemon', agentHubSessionId: 'a' };
    live.set(2, runner);
    lifecycle.exit(runner);
    expect(lifecycle.stopTarget('a')).toEqual({ state: 'exited' });
    const next = { pid: 3, startedBy: 'daemon', requestedResume: 'a' };
    live.set(3, next);
    expect(lifecycle.stopTarget('a')).toEqual({ runner: next });
    expect(lifecycle.stopTarget('PID-3garbage')).toEqual({ state: 'not-found' });
    const result = lifecycle.waitForRegistration(next, 1000);
    Object.assign(next, { agentHubSessionId: 'a' });
    lifecycle.registered(next);
    expect(await result).toEqual({ type: 'success', sessionId: 'a' });
    expect(lifecycle.stopTarget('a')).toEqual({ runner: next });
});

it('routes recovered exits through archive once, holds only the matching resume and retains encryption', async () => {
    const { lifecycle, live, finished, archive } = fixture();
    const runner = { pid: 10, startedBy: 'daemon', agentHubSessionId: 'a', encryption: {} as any };
    live.set(10, runner);
    let finish!: () => void;
    archive.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await lifecycle.reconcile(async () => 'exited');
    lifecycle.exit(runner);
    expect(archive).toHaveBeenCalledOnce();
    expect(finished.get('a')).toBe(runner);
    const resume = vi.fn();
    const pending = lifecycle.beforeResume('a').then(resume);
    await lifecycle.beforeResume('b');
    expect(resume).not.toHaveBeenCalled();
    finish();
    await pending;
    expect(resume).toHaveBeenCalledOnce();
});

it('does not archive a replacement owner or discard the live runner after asynchronous probes', async () => {
    const { lifecycle, live, archive } = fixture();
    const runner = { pid: 3, startedBy: 'daemon', agentHubSessionId: 'a' };
    live.set(3, runner);
    live.set(4, { ...runner, pid: 4 });
    lifecycle.exit(runner);
    const replacement = { ...runner, pid: 4, agentHubSessionId: 'b' };
    await lifecycle.reconcile(async () => { live.set(4, replacement); return 'exited'; });
    expect(live.get(4)).toBe(replacement);
    expect(archive).not.toHaveBeenCalled();
});

it('releases the heartbeat guard after a failed check without overlapping checks', async () => {
    const failed = vi.fn();
    const task = vi.fn(async () => {}).mockRejectedValueOnce(new Error('state unreadable'));
    const tick = createHeartbeatTask(task, failed);
    await Promise.all([tick(), tick()]);
    expect(task).toHaveBeenCalledOnce();
    expect(failed).toHaveBeenCalledOnce();
    await tick();
    expect(task).toHaveBeenCalledTimes(2);
});

it('fences a pending heartbeat and future ticks when daemon shutdown begins', async () => {
    const controller = new AbortController();
    const persist = vi.fn();
    const check = vi.fn(async (signal: AbortSignal) => {
        await Promise.resolve();
        if (!signal.aborted) persist();
    });
    const tick = createHeartbeatTask(check, vi.fn(), controller.signal);
    const pending = tick();
    controller.abort();
    await pending;
    await tick();
    expect(persist).not.toHaveBeenCalled();
    expect(check).toHaveBeenCalledOnce();
    expect(check).toHaveBeenCalledWith(controller.signal);
});

it('never reports a successful registration while stopping and clears the waiter', async () => {
    const { lifecycle, live } = fixture();
    const runner = { pid: 18, startedBy: 'daemon', lifecycleState: 'stopping' as const, agentHubSessionId: 's' };
    live.set(18, runner);
    const result = lifecycle.waitForRegistration(runner, 1000);
    lifecycle.registered(runner);
    expect(await result).toMatchObject({ type: 'error' });
});

it('releases exited child handles and bounds hot history without losing cold resume', async () => {
    const { live, finished, lifecycle } = fixture();
    const load = vi.fn((id: string) => ({ pid: 0, startedBy: 'persisted', agentHubSessionId: id }));
    for (let i = 0; i < 1024; i++) {
        const runner = { pid: i + 100, agentHubSessionId: 'sid-' + i, startedBy: 'daemon',
            encryption: {} as any, childProcess: { pid: i + 100 } as any };
        live.set(runner.pid, runner);
        lifecycle.exit(runner);
        await lifecycle.beforeResume(runner.agentHubSessionId);
    }
    expect(finished.size).toBeLessThanOrEqual(128);
    expect(finished.get('sid-1023')?.childProcess).toBeUndefined();
    expect(lifecycle.lookup('sid-1023', load)?.pid).toBe(1123);
    expect(load).not.toHaveBeenCalled();
    expect(lifecycle.lookup('sid-1', load)).toMatchObject({ pid: 0, agentHubSessionId: 'sid-1' });
    expect(load).toHaveBeenCalledOnce();
    live.set(27, { pid: 27, agentHubSessionId: 'sid-1', startedBy:'daemon' });
    expect(lifecycle.lookup('sid-1', load)?.pid).toBe(27);
});

it('does not resurrect a finished session on an expired local cache hit', async () => {
    const { live, lifecycle } = fixture();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1);
    try {
        const runner = { pid: 11, startedBy: 'daemon', agentHubSessionId:'s', encryption:{} as any };
        live.set(11, runner);
        lifecycle.exit(runner);
        await lifecycle.beforeResume('s');
        clock.mockReturnValue(15 * 86400_000);
        expect(lifecycle.lookup('s', () => undefined)).toBeUndefined();
    } finally { clock.mockRestore(); }
});
