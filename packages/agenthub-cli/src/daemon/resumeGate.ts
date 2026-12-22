import type { SpawnSessionOptions, SpawnSessionResult } from '../modules/common/registerCommonHandlers';
import type { TrackedSession } from './types';

export function createResumeGate() {
    const launches = new Map<string, { work:Promise<SpawnSessionResult>; signature:string }>();
    return async (sessionId: string, owner: () => TrackedSession | undefined, launch: () => Promise<SpawnSessionResult>,
        intent?: {runnerEpoch?:number; model?:string;permissionMode?:string}): Promise<SpawnSessionResult> => {
        const signature = JSON.stringify([intent?.runnerEpoch,intent?.model,intent?.permissionMode]);
        const pending = launches.get(sessionId);
        if (pending) return pending.signature === signature ? pending.work :
            {type:'error', errorMessage:'A different resume is pending. Refresh the session before retrying.'};
        const active = owner();
        if (active) {
            if (intent && intent.runnerEpoch !== active.encryption?.runnerEpoch)
                return {type:'error',errorMessage:'Runner ownership changed. Refresh the session before retrying.'};
            if (active.lifecycleState && active.lifecycleState !== 'running') {
                return { type: 'error', errorMessage: 'Session is still stopping. Retry after it exits.' };
            }
            if (!active.agentHubSessionId && (active.requestedMirror || active.requestedResume)) {
                return { type: 'error', errorMessage: 'Session is starting. Retry after registration.' };
            }
            return { type: 'success', sessionId: active.agentHubSessionId ?? sessionId };
        }
        const work = launch();
        launches.set(sessionId, {work,signature});
        try { return await work; }
        finally { launches.delete(sessionId); }
    };
}

export const mirrorKey = (codex?: string, claude?: string) =>
    codex ? 'codex:' + codex : claude ? 'claude:' + claude : undefined;

export function launchKey(options: SpawnSessionOptions) {
    return mirrorKey(options.officialMirrorCodexThreadId, options.officialMirrorClaudeSessionId)
        ?? (options.agent === 'codex'
            ? mirrorKey(options.resumeCodexThreadId)
            : mirrorKey(undefined, options.resumeClaudeSessionId));
}

// An official takeover and a resume can refer to the same provider thread.
// A resume cannot silently redirect the caller to a different AgentHub session.
export function createProviderGate(children: () => TrackedSession[]) {
    const gate = createResumeGate();
    return async (key: string | undefined, expectedId: string | undefined, launch: () => Promise<SpawnSessionResult>): Promise<SpawnSessionResult> => {
        if (!key) return launch();
        const result = await gate(key, () => children().find(item => {
            const meta = item.agenthubSessionMetadataFromLocalWebhook;
            return item.requestedMirror === key || mirrorKey(meta?.codexThreadId, meta?.claudeSessionId) === key;
        }), launch);
        if (expectedId && result.type === 'success' && result.sessionId !== expectedId) {
            return { type: 'error', errorMessage: 'Provider thread is already owned by another AgentHub session.' };
        }
        return result;
    };
}
