import type { Session } from './storageTypes';
import type { Message } from './typesMessage';

export function canPruneEmptyArchive(session: Session, now: number): boolean {
    const m = session.metadata;
    return (
        !!m &&
        (m.flavor === 'codex' || m.flavor === 'claude') &&
        m.lifecycleState === 'archived' &&
        !!m.machineId &&
        !m.codexThreadId &&
        !m.claudeSessionId &&
        !m.officialMirror &&
        !m.parentSessionId &&
        !m.forkedFromMessageId &&
        !m.isSideChat &&
        !m.lastUserMessage &&
        !m.summary &&
        !m.name &&
        session.active === false &&
        !session.thinking &&
        session.seq === 0 &&
        session.presence !== 'online' &&
        !session.draft &&
        !session.todos?.length &&
        !session.latestUsage &&
        Number.isSafeInteger(session.runnerEpoch) &&
        Math.max(session.activeAt, session.updatedAt) < now - 86400000
    );
}

export function historyExcerpt(messages: Message[]): string {
    return messages
        .filter((m) => m.kind === 'user-text' || (m.kind === 'agent-text' && !m.isThinking))
        .sort((a, b) => a.createdAt - b.createdAt)
        .slice(-12)
        .map((m) =>
            m.kind === 'user-text'
                ? 'User: ' + (m.displayText || m.text)
                : m.kind === 'agent-text'
                  ? 'Assistant: ' + m.text
                  : '',
        )
        .join('\n\n')
        .slice(-8000);
}
