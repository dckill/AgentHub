import { resolveSessionModes } from './sessionModes';
import type { Session } from './storageTypes';
import type { PermissionModeKey } from '@/utils/permissionMode';

function isSandboxEnabled(metadata: Session['metadata'] | null | undefined): boolean {
    const sandbox = metadata?.sandbox;
    return !!sandbox && typeof sandbox === 'object' && (sandbox as { enabled?: unknown }).enabled === true;
}

export function resolveMessageModeMeta(
    session: Pick<Session, 'permissionMode' | 'modelMode' | 'effortLevel' | 'metadata'>,
): { permissionMode: PermissionModeKey; model: string | null; effort: string | null } {
    if (session.metadata?.flavor === 'codex' || session.metadata?.flavor === 'claude') {
        const { permissionMode, modelMode, effortLevel } = resolveSessionModes(session);
        return {
            permissionMode: permissionMode?.key ?? 'default',
            model: modelMode && modelMode.key !== 'default' ? modelMode.key : null,
            effort: effortLevel?.key ?? null,
        };
    }
    const sandboxEnabled = isSandboxEnabled(session.metadata);
    const permissionMode: PermissionModeKey =
        session.permissionMode && session.permissionMode !== 'default'
            ? session.permissionMode
            : sandboxEnabled
              ? 'bypassPermissions'
              : 'default';

    const modelMode = session.modelMode || 'default';
    const model = modelMode !== 'default' ? modelMode : null;

    return {
        permissionMode,
        model,
        effort: session.effortLevel || null,
    };
}
