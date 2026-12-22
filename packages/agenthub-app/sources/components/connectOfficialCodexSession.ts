import { AgentHubError } from '@/utils/errors';
import type { SessionRowData } from '@/sync/storage';
import type { SpawnSessionOptions, SpawnSessionResult } from '@/sync/ops';

export class DesktopSessionUnavailable extends Error {
    constructor(public readonly reason: 'directory' | 'session') {
        super(reason);
    }
}

interface ConnectOfficialCodexSessionOptions {
    session: Pick<
        SessionRowData,
        'source' | 'previewSessionId' | 'machineId' | 'path' | 'codexThreadId' | 'claudeSessionId'
    > &
        Partial<Pick<SessionRowData, 'name'>>;
    isCurrent?: () => boolean;
    spawnSession: (
        options: Pick<
            SpawnSessionOptions,
            | 'machineId'
            | 'directory'
            | 'approvedNewDirectoryCreation'
            | 'agent'
            | 'officialMirrorCodexThreadId'
            | 'officialMirrorClaudeSessionId'
        >,
    ) => Promise<SpawnSessionResult>;
    ensureSessionLoaded: (sessionId: string) => Promise<{
        id: string;
        active?: boolean;
        metadata?: {
            machineId?: string | null;
            codexThreadId?: string | null;
            claudeSessionId?: string | null;
            lifecycleState?: string | null;
        } | null;
    } | null>;
    onSessionVisible: (sessionId: string) => void;
    startOfficialResumeSession: (sessionId: string, threadId: string, title?: string | null) => void;
    navigateToSession: (sessionId: string) => void;
}

export async function connectOfficialCodexSession({
    session,
    spawnSession,
    ensureSessionLoaded,
    onSessionVisible,
    startOfficialResumeSession,
    navigateToSession,
    isCurrent = () => true,
}: ConnectOfficialCodexSessionOptions): Promise<void> {
    if (!isCurrent()) {
        return;
    }
    if (!session.machineId || !session.path) {
        return;
    }

    const isCodex = session.source === 'official-codex' && !!session.codexThreadId;
    const isClaude = session.source === 'official-claude' && !!session.claudeSessionId;
    if (!isCodex && !isClaude) {
        return;
    }

    const result = session.previewSessionId
        ? { type: 'success' as const, sessionId: session.previewSessionId }
        : await spawnSession({
              machineId: session.machineId,
              directory: session.path,
              approvedNewDirectoryCreation: false,
              agent: isClaude ? 'claude' : 'codex',
              officialMirrorCodexThreadId: isCodex ? session.codexThreadId! : undefined,
              officialMirrorClaudeSessionId: isClaude ? session.claudeSessionId! : undefined,
          });
    if (!isCurrent()) {
        return;
    }

    if (result.type === 'error') throw new AgentHubError(result.errorMessage, false);
    if (result.type !== 'success') throw new DesktopSessionUnavailable('directory');

    const loaded = await ensureSessionLoaded(result.sessionId);
    if (!isCurrent()) {
        return;
    }
    const metadata = loaded?.metadata;
    const nativeId = isClaude ? metadata?.claudeSessionId : metadata?.codexThreadId;
    const expectedId = isClaude ? session.claudeSessionId : session.codexThreadId;
    if (
        !loaded ||
        loaded.id !== result.sessionId ||
        (metadata?.machineId && metadata.machineId !== session.machineId) ||
        (nativeId && nativeId !== expectedId) ||
        metadata?.lifecycleState === 'archived' ||
        (session.previewSessionId &&
            (!loaded.active || metadata?.machineId !== session.machineId || nativeId !== expectedId))
    )
        throw new DesktopSessionUnavailable('session');
    onSessionVisible(result.sessionId);
    if (!isCurrent()) {
        return;
    }
    startOfficialResumeSession(
        result.sessionId,
        isClaude ? session.claudeSessionId! : session.codexThreadId!,
        session.name,
    );
    if (!isCurrent()) {
        return;
    }
    navigateToSession(result.sessionId);
}
