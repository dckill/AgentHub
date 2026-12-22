import { matchesTakeoverModes, type TakeoverModes } from './sessionModes';
import { resolveMessageModeMeta } from './messageMeta';
import type { RpcRequestFor, RpcResponseFor } from '@artsum/agenthub-wire';
import type { Session } from './storageTypes';
import { isPathInProjectScope } from './sessionWorkbench';

export type DesktopSource = RpcRequestFor<'desktop-session-preview'>;
export type DesktopPreview = RpcResponseFor<'desktop-session-preview'>;
export type TakeoverFailure =
    | 'modes'
    | 'changed'
    | 'busy'
    | 'unavailable'
    | 'uncertain'
    | 'denied'
    | 'unsent'
    | 'cancelled';
export type TakeoverResult = { sessionId: string } | { failure: TakeoverFailure };

type Request = {
    source: DesktopSource;
    machineId: string;
    preview: DesktopPreview;
    text: string;
    current: () => boolean;
    claim: (params: RpcRequestFor<'desktop-session-claim'>) => Promise<RpcResponseFor<'desktop-session-claim'>>;
    load: (id: string) => Promise<Pick<Session, 'id' | 'metadata' | 'active'> | null>;
    modes: TakeoverModes;
    send: (id: string, text: string, modes: TakeoverModes) => Promise<{ sent: boolean; controlDenied?: boolean }>;
};

// Claim only on explicit send. Never retry a write on an ambiguous transport result.
export async function sendDesktopPrompt(request: Request): Promise<TakeoverResult> {
    const { current, source, machineId, preview, text } = request;
    if (!current() || !text.trim()) return { failure: 'cancelled' };
    if (preview.busy) return { failure: 'busy' };
    let result: RpcResponseFor<'desktop-session-claim'>;
    try {
        result = await request.claim({ ...source, revision: preview.revision });
    } catch (error) {
        if ((error as { code?: string })?.code === 'NOT_CONNECTED') return { failure: 'unavailable' };
        return { failure: 'uncertain' };
    }
    if (!current()) return { failure: 'cancelled' };
    if (result.type === 'error' && result.errorMessage === 'DESKTOP_BUSY') return { failure: 'busy' };
    if (result.type !== 'success')
        return {
            failure: result.type === 'error' && result.errorMessage === 'DESKTOP_CHANGED' ? 'changed' : 'unavailable',
        };
    try {
        const session = await request.load(result.sessionId);
        if (!current()) return { failure: 'cancelled' };
        const m = session?.metadata;
        if (
            !session?.active ||
            session.id !== result.sessionId ||
            !m ||
            m.machineId !== machineId ||
            m.lifecycleState === 'archived' ||
            m.isSideChat ||
            !isPathInProjectScope(m.path, source.cwd) ||
            (m.flavor && m.flavor !== source.provider) ||
            (source.provider === 'codex' ? m.codexThreadId : m.claudeSessionId) !== source.id
        )
            return { failure: 'unavailable' };
        const meta = resolveMessageModeMeta({ ...request.modes, metadata: { ...m, flavor: source.provider } });
        if (!matchesTakeoverModes(request.modes, meta)) return { failure: 'modes' };
        const sent = await request.send(result.sessionId, text.trim(), request.modes);
        if (!current()) return { failure: 'cancelled' };
        return sent.sent ? { sessionId: result.sessionId } : { failure: sent.controlDenied ? 'denied' : 'unsent' };
    } catch {
        return { failure: 'uncertain' };
    }
}
