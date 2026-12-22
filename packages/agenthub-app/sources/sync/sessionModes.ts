import {
    getAvailableModels,
    getAvailablePermissionModes,
    getDefaultEffortKeyForModel,
    getEffortLevelsForModel,
    resolveCurrentOption,
    type ModelMode,
} from '@/components/modelModeOptions';
import type { Session } from './storageTypes';

export type SessionModes = Pick<Session, 'permissionMode' | 'modelMode' | 'effortLevel'>;

export function resolveSessionModes(
    session: SessionModes & Pick<Session, 'metadata'>,
    translate: (key: any) => string = String,
    catalog?: ModelMode[],
) {
    const { metadata } = session;
    const flavor = metadata?.flavor;
    // The Claude runner does not accept dontAsk on remote messages.
    const availableModes = getAvailablePermissionModes(flavor, metadata, translate).filter(
        (mode) => flavor !== 'claude' || mode.key !== 'dontAsk',
    );
    const availableModels = catalog ?? getAvailableModels(flavor, metadata, translate);
    // The runtime catalog may arrive after the first session snapshot.
    if (!catalog && !metadata?.models?.length) {
        const model = session.modelMode ?? metadata?.currentModelCode;
        if (model && !availableModels.some((m) => m.key === model)) availableModels.push({ key: model, name: model });
    }
    const sandbox = metadata?.sandbox;
    const managed = !!sandbox && typeof sandbox === 'object' && (sandbox as { enabled?: unknown }).enabled === true;
    // Never infer unrestricted Codex access from desktop metadata.
    // Managed Claude sessions retain their existing sandbox policy.
    const permissionMode = resolveCurrentOption(availableModes, [
        session.permissionMode === 'default' && managed ? null : session.permissionMode,
        managed && flavor === 'claude' ? 'bypassPermissions' : 'default',
    ]);
    const modelMode = resolveCurrentOption(availableModels, [session.modelMode, metadata?.currentModelCode, 'default']);
    const key = modelMode?.key ?? 'default';
    const availableEffortLevels = getEffortLevelsForModel(flavor, key, translate, availableModels);
    const effortLevel = resolveCurrentOption(availableEffortLevels, [
        session.effortLevel,
        metadata?.currentThoughtLevelCode,
        getDefaultEffortKeyForModel(flavor, key, availableModels),
        availableEffortLevels[0]?.key,
    ]);
    return { availableModes, permissionMode, availableModels, modelMode, availableEffortLevels, effortLevel };
}

export type TakeoverModes = { permissionMode: string; modelMode: string; effortLevel: string };
export function matchesTakeoverModes(
    modes: TakeoverModes,
    meta: { permissionMode: string; model: string | null; effort: string | null },
) {
    return (
        modes.permissionMode === meta.permissionMode &&
        modes.modelMode === (meta.model ?? 'default') &&
        modes.effortLevel === meta.effort
    );
}
