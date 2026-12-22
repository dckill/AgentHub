import { it, expect, vi } from 'vitest';
import { createResumeGate } from './resumeGate';

it('coalesces concurrent resumes, recognizes a running owner and releases failed launches', async () => {
    const gate = createResumeGate();
    const start = vi.fn(async () => ({ type: 'error' as const, errorMessage: 'offline' }));
    const go = () => gate('s', () => undefined, start);
    await Promise.all([go(), go()]);
    expect(start).toHaveBeenCalledOnce();
    await go();
    expect(start).toHaveBeenCalledTimes(2);
    expect(await gate('s', () => ({ pid: 2, startedBy: 'daemon' }), start)).toMatchObject({ type: 'success', sessionId: 's' });
    expect(await gate('s', () => ({ pid: 2, startedBy: 'daemon', lifecycleState: 'stopping' }), start)).toMatchObject({ type: 'error' });
    expect(start).toHaveBeenCalledTimes(2);
});

it('returns the actual session for an official mirror and refuses an unregistered owner', async () => {
    const gate = createResumeGate();
    const start = vi.fn();
    const owner = {pid:5, startedBy:'daemon', requestedMirror:'codex:t'};
    expect(await gate('codex:t', () => owner, start)).toMatchObject({type:'error'});
    expect(await gate('codex:t', () => ({...owner, agentHubSessionId:'real'}), start)).toEqual({type:'success',sessionId:'real'});
    expect(start).not.toHaveBeenCalled();
});

it('shares a provider launch between takeover and resume but never substitutes another session', async () => {
    const { createProviderGate } = await import('./resumeGate');
    const gate = createProviderGate(() => []);
    const launch = vi.fn(async () => ({ type: 'success' as const, sessionId: 'a' }));
    const [takeover, resume, another, independent] = await Promise.all([
        gate('codex:t', undefined, launch),
        gate('codex:t', 'a', launch),
        gate('codex:t', 'b', launch),
        gate('claude:t', undefined, launch),
    ]);
    expect(takeover).toEqual(resume);
    expect(another.type).toBe('error');
    expect(independent.type).toBe('success');
    expect(launch).toHaveBeenCalledTimes(2);
});

it('recognizes duplicate fork launches without collapsing independent new sessions', async () => {
    const { launchKey } = await import('./resumeGate');
    expect(launchKey({ directory: '/repo', agent: 'codex', resumeCodexThreadId: 'fork' })).toBe('codex:fork');
    expect(launchKey({ directory: '/repo', agent: 'claude', resumeClaudeSessionId: 'fork' })).toBe('claude:fork');
    expect(launchKey({ directory: '/repo', agent: 'codex' })).toBeUndefined();
});

it('does not report another generation or model as a successful resume',async()=>{
    const gate = createResumeGate();
    const launch = vi.fn(async()=>({type:'success' as const,sessionId:'s'}));
    const a = gate('s',()=>undefined,launch,{runnerEpoch:1,model:'a'});
    const b = gate('s',()=>undefined,launch,{runnerEpoch:2,model:'a'});
    const c = gate('s',()=>undefined,launch,{runnerEpoch:1,model:'b'});
    expect((await Promise.all([a,b,c])).map(r=>r.type)).toEqual(['success','error','error']);
    expect(launch).toHaveBeenCalledOnce();
    expect((await gate('s',()=>({encryption:{runnerEpoch:2}} as never),launch,{runnerEpoch:1})).type).toBe('error');
});
