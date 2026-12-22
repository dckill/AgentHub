import type { Session } from './storageTypes';

export function isPendingCodexMirror(session: Session): boolean {
    const meta = session.metadata;
    return (
        !!meta?.codexThreadId &&
        meta.officialMirror?.provider === 'codex' &&
        meta.officialMirror.id === meta.codexThreadId &&
        !meta.isSideChat
    );
}

export function isPendingDesktopMirror(session: Session) {
    const meta = session.metadata;
    const mirror = meta?.officialMirror;
    return (
        isPendingCodexMirror(session) ||
        (!!mirror?.pending && mirror.provider === 'claude' && mirror.id === meta?.claudeSessionId && !meta.isSideChat)
    );
}

export function isTopLevelSession(session: Session): boolean {
    return session.metadata?.isSideChat !== true && !(session.active && isPendingDesktopMirror(session));
}

export function selectSideChatSessions(sessions: Iterable<Session>, parentSessionId: string | null): Session[] {
    if (!parentSessionId) return [];
    return Array.from(sessions)
        .filter(
            (session) =>
                session.metadata?.isSideChat === true &&
                session.metadata?.parentSessionId === parentSessionId &&
                session.metadata?.lifecycleState !== 'archived',
        )
        .sort((a, b) => a.createdAt - b.createdAt);
}
