import { t } from '@/text';
import { type ManagedCredential } from '@/sync/apiCredentials';
import { type PermissionMode, type ModelMode, type EffortLevel } from '@/components/modelModeOptions';
import { type PickerItem } from '@/components/PathPickerContent';
import type { PickerType } from './NewSessionSetupControls';
const WORKTREE_FIXED_ITEMS: PickerItem[] = [
    { key: '__none__', label: t('newSession.noWorktree') },
    { key: '__new__', label: t('newSession.newWorktree') },
];

type PickerOptions = {
    activePicker: PickerType | null;
    availableAgents: readonly { key: string; label: string }[];
    selectedAgent: string;
    modelModes: readonly ModelMode[];
    currentModelKey: string;
    effortLevels: readonly EffortLevel[];
    currentEffort?: EffortLevel | null;
    permissionModes: readonly PermissionMode[];
    currentPermission?: PermissionMode | null;
    machineItems: PickerItem[];
    selectedMachineId: string | null;
    worktreeKey: string | null;
    worktreeItems: PickerItem[];
    selectedAgentCredentials: ManagedCredential[];
    selectedCredentialId: string | null;
};

export function newSessionPickerData({
    activePicker,
    availableAgents,
    selectedAgent,
    modelModes,
    currentModelKey,
    effortLevels,
    currentEffort,
    permissionModes,
    currentPermission,
    machineItems,
    selectedMachineId,
    worktreeKey,
    worktreeItems,
    selectedAgentCredentials,
    selectedCredentialId,
}: PickerOptions) {
    switch (activePicker) {
        case 'agent':
            return {
                title: t('newSession.setup.agent.title'),
                items: availableAgents.map(({ key, label }) => ({ key, label })),
                selectedKey: selectedAgent,
            };
        case 'model':
            return {
                title: t('agentInput.model.title'),
                items: modelModes.map(({ key, name }) => ({ key, label: name })),
                selectedKey: currentModelKey,
            };
        case 'effort':
            return {
                title: t('agentInput.effort.title'),
                items: effortLevels.map(({ key, name }) => ({ key, label: name })),
                selectedKey: currentEffort?.key ?? null,
            };
        case 'permission':
            return {
                title: t('agentInput.permissionMode.title'),
                items: permissionModes.map(({ key, name, description }) => ({
                    key,
                    label: name,
                    subtitle: description ?? undefined,
                })),
                selectedKey: currentPermission?.key ?? null,
            };
        case 'machine':
            return {
                title: t('newSession.machine'),
                items: machineItems,
                selectedKey: selectedMachineId,
                searchPlaceholder: t('newSession.searchMachines'),
            };
        case 'worktree':
            return {
                title: t('newSession.worktree'),
                fixedItems: WORKTREE_FIXED_ITEMS,
                items: worktreeItems,
                selectedKey: worktreeKey,
                searchPlaceholder: t('newSession.searchWorktrees'),
            };
        case 'credential':
            return {
                title: t('newSession.selectCredential'),
                fixedItems: [
                    { key: '__host__', label: t('newSession.useHostCredentials') },
                    {
                        key: '__add__',
                        label: t('credentials.addCredential'),
                        subtitle: t('credentials.noCredentialsSubtitle'),
                    },
                    ...(selectedAgentCredentials.length > 0
                        ? [{ key: '__manage__', label: t('credentials.title') }]
                        : []),
                ],
                items: selectedAgentCredentials.map((c) => ({
                    key: c.id,
                    label: c.label,
                    subtitle: c.baseUrl ?? undefined,
                })),
                selectedKey: selectedCredentialId ?? '__host__',
                searchPlaceholder: t('newSession.searchCredentials'),
            };
        default:
            return null;
    }
}
