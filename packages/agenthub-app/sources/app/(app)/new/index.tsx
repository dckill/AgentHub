import { hasWorkspaceWriter } from '@/sync/sessionNavigation';
import { deliverFirstPrompt, readLaunch } from '@/sync/firstPrompt';
import React from 'react';
import { ChoiceSheet } from '@/components/ChoiceSheet';
import {
    View,
    Text,
    Platform,
    Pressable,
    TextInput,
    ScrollView,
    LayoutAnimation,
    ActivityIndicator,
    Image as RNImage,
    Keyboard,
} from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import Octicons from '@expo/vector-icons/Octicons';
import { LinearGradient } from 'expo-linear-gradient';
import { useRouter } from 'expo-router';
import { MultiTextInput, MULTI_TEXT_INPUT_LINE_HEIGHT, type KeyPressEvent } from '@/components/MultiTextInput';
import { useUnistyles } from 'react-native-unistyles';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import Constants from 'expo-constants';
import { useHeaderHeight } from '@/utils/responsive';
import { t } from '@/text';
import { useAllMachines, useSessions, useSetting, storage } from '@/sync/storage';
import { encryptedOutboxStorage, type NewSessionAgentType } from '@/sync/persistence';
import { getServerUrl } from '@/sync/serverConfig';
import { CryptoDigestAlgorithm, digestStringAsync } from 'expo-crypto';
import { sync } from '@/sync/sync';
import { runSessionActionRequest } from '@/sync/sessionActionRequestLifecycle';
import { isMachineOnline } from '@/utils/machineUtils';
import { machineListCodexModels, machineSpawnNewSession } from '@/sync/ops';
import { createWorktree, listWorktrees } from '@/utils/worktree';
import { resolveAbsolutePath } from '@/utils/pathUtils';
import { formatPathRelativeToHome, formatLastSeen } from '@/utils/sessionUtils';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { useNewSessionDraft } from '@/hooks/useNewSessionDraft';
import { Modal } from '@/modal';
import { useAuth } from '@/auth/AuthContext';
import { listCredentials, getCredentialEnvVars, type ManagedCredential } from '@/sync/apiCredentials';
import { runCredentialsLoad } from '../settings/credentialsLifecycle';
import { isSupportedClientAgent, type SupportedClientAgent } from '@/sync/agentTypes';
import type { Machine, Session } from '@/sync/storageTypes';
import { buildProjectKey } from '@/utils/projectIcons';
import { restoreProjectCustomizationForExplicitSession } from '@/sync/projectVisibility';
import {
    getAvailableNewSessionAgents,
    getInitialMachineId,
    shouldClearSelectedCredential,
    shouldShowCredentialSelectorRow,
    ALL_NEW_SESSION_AGENTS,
    getNewSessionConfigItems,
    resolveModeSelection,
    resolveNewSessionAgent,
    type NewSessionConfigItem,
    type NewSessionSetupCopyKey,
} from '@/utils/newSessionState';
import {
    getHardcodedPermissionModes,
    getHardcodedModelModes,
    getCodexRuntimeModelModes,
    getEffortLevelsForModel,
    getDefaultEffortKeyForModel,
    getDefaultModelKey,
    getSupportsWorktree,
    type PermissionMode,
    type ModelMode,
    type EffortLevel,
} from '@/components/modelModeOptions';
import { isRunningOnMac } from '@/utils/platform';
import { type PickerItem, normalizePathForComparison, trimPathInput } from '@/components/PathPickerContent';
import { getAmberRaisedButtonVisuals } from '@/components/amberVisuals';
import { getAccessibleActionProps } from '@/components/accessibilityProps';
import { getComposerSendButtonHighlightGeometry } from '@/components/composerVisuals';
import { GlassSurface } from '@/components/glass/GlassSurface';
import { useSettingsScale } from '@/hooks/useScale';
import { getSpaceKeyActivationProps } from '@/components/keyboardActivation';
import { pickerStyles, styles } from './newSessionStyles';

// Agent icon assets
const agentIcons = {
    claude: require('@/assets/images/icon-claude.png'),
    codex: require('@/assets/images/icon-gpt.png'),
};

function getInitialPermissionModeKey(agent: NewSessionAgentType): string {
    return agent === 'codex' ? 'yolo' : 'bypassPermissions';
}

type AgentKey = NewSessionAgentType;
const ALL_AGENTS = ALL_NEW_SESSION_AGENTS;

type PickerType = 'machine' | 'worktree' | 'credential' | 'agent' | 'model' | 'effort' | 'permission';

type PermissionStyle = { color: string; icon: 'play-forward' | 'pause' };

const COMPOSER_INPUT_VERTICAL_PADDING = Platform.OS === 'web' ? 10 : 8;
const MINIMUM_TAP_TARGET = 44;
const COMPOSER_SEND_BUTTON_SIZE = MINIMUM_TAP_TARGET;
const COMPOSER_SEND_BUTTON_MARGIN_BOTTOM = Math.max(
    0,
    Math.round((MULTI_TEXT_INPUT_LINE_HEIGHT + COMPOSER_INPUT_VERTICAL_PADDING * 2 - COMPOSER_SEND_BUTTON_SIZE) / 2),
);
const WORKTREE_PATH_DEBOUNCE_MS = 300;

const NEW_SESSION_ITEM_ICONS: Record<NewSessionConfigItem['key'], keyof typeof Ionicons.glyphMap> = {
    machine: 'desktop-outline',
    path: 'folder-open-outline',
    agent: 'sparkles-outline',
    permission: 'shield-checkmark-outline',
    credential: 'key-outline',
    worktree: 'git-branch-outline',
};

function getPermissionStyle(key: string): PermissionStyle | null {
    switch (key) {
        case 'acceptEdits':
        case 'auto_edit':
            return { color: '#A78BFA', icon: 'play-forward' };
        case 'plan':
            return { color: '#5EABA4', icon: 'pause' };
        case 'dontAsk':
        case 'safe-yolo':
            return { color: '#FBBF24', icon: 'play-forward' };
        case 'bypassPermissions':
        case 'yolo':
            return { color: '#F87171', icon: 'play-forward' };
        case 'read-only':
            return { color: '#60A5FA', icon: 'pause' };
        default:
            return null;
    }
}

// All choices share the same keyboard, search and selection behavior.
function PickerContent({
    title,
    fixedItems,
    items,
    selectedKey,
    onSelect,
    searchPlaceholder,
}: {
    title: string;
    fixedItems?: PickerItem[];
    items: PickerItem[];
    selectedKey: string | null;
    onSelect: (key: string) => void;
    searchPlaceholder?: string;
}) {
    const { theme } = useUnistyles();
    const { s } = useSettingsScale();
    const [search, setSearch] = React.useState('');

    const filtered = React.useMemo(() => {
        if (!search) return items;
        const q = search.toLowerCase();
        return items.filter((item) => item.label.toLowerCase().includes(q));
    }, [search, items]);

    const renderOption = (item: PickerItem) => {
        const isSelected = item.key === selectedKey;
        return (
            <Pressable
                key={item.key}
                accessibilityRole="radio"
                accessibilityLabel={item.label}
                accessibilityState={{ checked: isSelected }}
                aria-checked={isSelected}
                {...getSpaceKeyActivationProps(() => onSelect(item.key))}
                style={(p) => [
                    pickerStyles.option,
                    { gap: s(12), paddingHorizontal: s(12), paddingVertical: s(12), borderRadius: s(12) },
                    p.pressed && pickerStyles.optionPressed,
                    item.dimmed && { opacity: 0.45 },
                ]}
                onPress={() => onSelect(item.key)}
            >
                <Octicons
                    name={isSelected ? 'check-circle-fill' : 'circle'}
                    size={s(16)}
                    color={isSelected ? theme.colors.button.primary.background : theme.colors.textSecondary}
                />
                <View style={{ flex: 1 }}>
                    <Text style={[pickerStyles.optionText, { color: theme.colors.text, fontSize: s(15) }]}>
                        {item.label}
                    </Text>
                    {item.subtitle && (
                        <Text style={[pickerStyles.optionText, { color: theme.colors.textSecondary, fontSize: s(13) }]}>
                            {item.subtitle}
                        </Text>
                    )}
                </View>
            </Pressable>
        );
    };

    return (
        <View style={[pickerStyles.container, { paddingHorizontal: s(16), paddingBottom: s(8) }]}>
            {(!!searchPlaceholder || items.length > 6 || !!search) && (
                <View
                    style={[
                        pickerStyles.searchRow,
                        {
                            backgroundColor: theme.colors.input.background,
                            gap: s(10),
                            paddingHorizontal: s(12),
                            minHeight: MINIMUM_TAP_TARGET,
                            paddingVertical: 0,
                            borderRadius: s(12),
                            marginBottom: s(8),
                        },
                    ]}
                >
                    <Ionicons name="search" size={s(16)} color={theme.colors.textSecondary} />
                    <TextInput
                        value={search}
                        onChangeText={setSearch}
                        placeholder={searchPlaceholder ?? t('newSession.searchFallback')}
                        placeholderTextColor={theme.colors.textSecondary}
                        style={[pickerStyles.searchInput, { color: theme.colors.text, fontSize: s(15) }]}
                        autoCapitalize="none"
                        autoCorrect={false}
                    />
                </View>
            )}

            <ScrollView
                role="radiogroup"
                accessibilityLabel={title}
                style={pickerStyles.optionList}
                keyboardShouldPersistTaps="handled"
            >
                {fixedItems?.map(renderOption)}
                {fixedItems && fixedItems.length > 0 && filtered.length > 0 && (
                    <View
                        style={[
                            pickerStyles.divider,
                            { backgroundColor: theme.colors.divider, marginHorizontal: s(12), marginVertical: s(4) },
                        ]}
                    />
                )}
                {filtered.map(renderOption)}
                {filtered.length === 0 && search.length > 0 && (
                    <Text
                        style={[
                            pickerStyles.emptyText,
                            { color: theme.colors.textSecondary, fontSize: s(14), paddingVertical: s(20) },
                        ]}
                    >
                        {t('sessionHistory.empty')}
                    </Text>
                )}
            </ScrollView>
        </View>
    );
}

// Helper: get machine display name
function getMachineName(machine: Machine): string {
    return machine.metadata?.displayName || machine.metadata?.host || 'unknown';
}

function NewSessionSetupCard({
    item,
    onPress,
    children,
    compact,
}: {
    item: NewSessionConfigItem;
    onPress?: () => void;
    children?: React.ReactNode;
    compact?: boolean;
}) {
    const { theme } = useUnistyles();
    const { s } = useSettingsScale();
    const isWarning = item.tone === 'warning';
    const iconColor = isWarning ? theme.colors.status.disconnected : theme.colors.accent;
    const iconName = NEW_SESSION_ITEM_ICONS[item.key];
    const cardBackground = isWarning
        ? `${theme.colors.status.disconnected}12`
        : theme.dark
          ? 'rgba(255, 255, 255, 0.052)'
          : theme.colors.glass.background;
    const cardBorderColor = isWarning
        ? theme.colors.status.disconnected
        : theme.dark
          ? 'rgba(238, 248, 250, 0.14)'
          : theme.colors.glass.border;

    const card = (
        <View style={[styles.setupCardPressable, { borderRadius: s(14) }]}>
            <View
                style={[
                    styles.setupCard,

                    { gap: s(10), borderRadius: s(14), padding: s(12) },
                    { backgroundColor: cardBackground, borderColor: cardBorderColor },
                    compact && [styles.setupCardCompact, { paddingVertical: s(10), paddingHorizontal: s(11) }],
                ]}
            >
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: s(10) }}>
                    <View
                        style={[
                            styles.setupIcon,
                            { backgroundColor: `${iconColor}16`, width: s(34), height: s(34), borderRadius: s(12) },
                        ]}
                    >
                        <Ionicons name={iconName} size={s(18)} color={iconColor} />
                    </View>
                    <View style={styles.setupCardBody}>
                        <View style={[styles.setupCardTitleRow, { gap: s(8) }]}>
                            <Text
                                style={[
                                    styles.setupCardTitle,
                                    { color: theme.colors.text, fontSize: s(14), lineHeight: s(18) },
                                ]}
                            >
                                {item.title}
                            </Text>
                            {onPress && (
                                <Ionicons
                                    name={item.key === 'path' ? 'chevron-forward' : 'chevron-down'}
                                    size={s(16)}
                                    color={theme.colors.textMuted}
                                />
                            )}
                        </View>
                        {!compact && (
                            <Text
                                style={[
                                    styles.setupCardDescription,
                                    {
                                        color: theme.colors.textSecondary,
                                        fontSize: s(12),
                                        lineHeight: s(17),
                                        marginTop: s(3),
                                    },
                                ]}
                                numberOfLines={2}
                            >
                                {item.description}
                            </Text>
                        )}
                        {!children && (
                            <Text
                                style={[
                                    styles.setupCardValue,
                                    { fontSize: s(14), lineHeight: s(19), marginTop: s(8) },
                                    compact && [
                                        styles.setupCardValueCompact,
                                        { marginTop: s(4), fontSize: s(13), lineHeight: s(17) },
                                    ],
                                    { color: isWarning ? theme.colors.status.disconnected : theme.colors.text },
                                ]}
                                numberOfLines={2}
                            >
                                {item.value}
                            </Text>
                        )}
                    </View>
                </View>
                {children}
            </View>
        </View>
    );

    if (!onPress) {
        return card;
    }

    return (
        <Pressable
            {...getAccessibleActionProps(item.title)}
            onPress={onPress}
            style={({ pressed }) => [pressed && styles.configRowPressed]}
        >
            {card}
        </Pressable>
    );
}

function NewSessionScreen() {
    const { theme } = useUnistyles();
    const { s } = useSettingsScale();
    const safeArea = useSafeAreaInsets();

    const amberButtonVisuals = getAmberRaisedButtonVisuals(theme);
    const headerHeight = useHeaderHeight();
    const router = useRouter();
    const navigateToSession = useNavigateToSession();

    // Real data sources
    const allMachines = useAllMachines({ includeOffline: true });
    const sessions = useSessions();
    const agentInputEnterToSend = useSetting('agentInputEnterToSend');
    const auth = useAuth();

    // Credential state
    const [credentials, setCredentials] = React.useState<ManagedCredential[]>([]);
    const [credentialLoadFailed, setCredentialLoadFailed] = React.useState(false);
    const loadCredentials = React.useCallback(
        async (signal?: AbortSignal) => {
            const credentials = auth.credentials;
            const generation = sync.getAccountGeneration();
            if (!credentials || generation === null) return;
            const isCurrent = () =>
                !signal?.aborted &&
                sync.getAccountGeneration() === generation &&
                sync.getCredentials()?.token === credentials.token;
            await runCredentialsLoad({
                fetchCredentials: () => listCredentials(credentials, signal),
                isCurrent,
                setCredentials,
                setLoadState: (state) => setCredentialLoadFailed(state === 'error'),
                setError: (error) => setCredentialLoadFailed(error !== null),
                errorMessage: t('credentials.loadFailed'),
            });
        },
        [auth.credentials],
    );
    React.useEffect(() => {
        const controller = new AbortController();
        void loadCredentials(controller.signal);
        return () => controller.abort();
    }, [loadCredentials]);
    React.useEffect(() => {
        setCredentials([]);
        setCredentialLoadFailed(false);
    }, [auth.credentials?.token]);
    const supportedCredentials = React.useMemo(
        () =>
            credentials.filter((credential): credential is ManagedCredential & { agent: SupportedClientAgent } =>
                isSupportedClientAgent(credential.agent),
            ),
        [credentials],
    );

    // Persisted draft state (survives navigation)
    const draft = useNewSessionDraft();
    const prompt = draft.input;
    const setPrompt = draft.setInput;
    const selectedAgent = draft.agentType;
    const setSelectedAgent = draft.setAgentType;
    const selectedMachineId = draft.selectedMachineId;
    const setSelectedMachineId = draft.setMachineId;
    const selectedPath = draft.selectedPath;
    const setSelectedPath = draft.setPath;
    const selectedCredentialId = draft.selectedCredentialId;
    const setSelectedCredentialId = draft.setCredentialId;
    const [worktreeKey, setWorktreeKey] = React.useState<string>(
        draft.worktreeKey ?? (draft.sessionType === 'worktree' ? '__new__' : '__none__'),
    );
    React.useEffect(() => {
        draft.setSessionType(worktreeKey !== '__none__' ? 'worktree' : 'simple');
        draft.setWorktreeKey(worktreeKey === '__none__' || worktreeKey === '__new__' ? null : worktreeKey);
    }, [worktreeKey]);

    // Local-only UI state (not persisted)
    const [isSpawning, setIsSpawning] = React.useState(false);
    const [activePicker, setActivePicker] = React.useState<PickerType | null>(null);

    const [codexRuntimeModels, setCodexRuntimeModels] = React.useState<ModelMode[] | null>(null);
    const [codexModelsLoading, setCodexModelsLoading] = React.useState(false);
    const [codexModelsFailed, setCodexModelsFailed] = React.useState(false);
    const [codexModelsRefreshKey, setCodexModelsRefreshKey] = React.useState(0);

    // Config collapse — auto-collapses when typing, expands when empty
    const [isConfigExpanded, setIsConfigExpanded] = React.useState(true);

    // Auto-select first machine when none selected (first-ever use, no draft)
    React.useEffect(() => {
        if (selectedMachineId) return;
        const initialMachineId = getInitialMachineId(allMachines);
        if (initialMachineId) {
            setSelectedMachineId(initialMachineId);
        }
    }, [allMachines, selectedMachineId]);

    const selectedMachine = React.useMemo(
        () => allMachines.find((m) => m.id === selectedMachineId) ?? null,
        [allMachines, selectedMachineId],
    );
    const selectedHomeDir = selectedMachine?.metadata?.homeDir;

    // Build machine picker items: online first, then offline
    const machineItems = React.useMemo<PickerItem[]>(() => {
        const sorted = [...allMachines].sort((a, b) => {
            const aOnline = isMachineOnline(a) ? 0 : 1;
            const bOnline = isMachineOnline(b) ? 0 : 1;
            return aOnline - bOnline;
        });
        return sorted.map((m) => ({
            key: m.id,
            label: getMachineName(m),
            subtitle: isMachineOnline(m)
                ? t('status.online')
                : t('status.lastSeen', { time: formatLastSeen(m.activeAt, false) }),
            dimmed: !isMachineOnline(m),
        }));
    }, [allMachines]);

    // Build path items from session history for selected machine
    const pathItems = React.useMemo<PickerItem[]>(() => {
        if (!selectedMachineId || !sessions) return [];
        const paths = new Set<string>();
        for (const s of sessions) {
            if (typeof s === 'string') continue;
            const session = s as Session;
            if (session.metadata?.machineId === selectedMachineId && session.metadata?.path) {
                paths.add(session.metadata.path);
            }
        }
        const homeDir = selectedMachine?.metadata?.homeDir;
        return Array.from(paths)
            .sort()
            .map((p) => ({
                key: p,
                label: formatPathRelativeToHome(p, homeDir),
            }));
    }, [selectedMachineId, sessions, selectedMachine]);

    // Auto-select first path when machine changes
    React.useEffect(() => {
        if (!selectedMachineId || selectedPath !== null) {
            return;
        }

        setSelectedPath(pathItems[0]?.label ?? '~');
    }, [selectedMachineId, pathItems, selectedPath, setSelectedPath]);

    const resolvedSelectedPath = React.useMemo(() => {
        return normalizePathForComparison(selectedPath, selectedHomeDir);
    }, [selectedHomeDir, selectedPath]);

    const [debouncedResolvedSelectedPath, setDebouncedResolvedSelectedPath] = React.useState<string | null>(
        resolvedSelectedPath,
    );

    React.useEffect(() => {
        if (!resolvedSelectedPath) {
            setDebouncedResolvedSelectedPath(null);
            return;
        }

        const timeout = setTimeout(() => {
            setDebouncedResolvedSelectedPath(resolvedSelectedPath);
        }, WORKTREE_PATH_DEBOUNCE_MS);

        return () => clearTimeout(timeout);
    }, [resolvedSelectedPath]);

    // Fetch existing worktrees from the selected machine/path
    const [worktreeItems, setWorktreeItems] = React.useState<PickerItem[]>([]);
    const [worktreeLoadFailed, setWorktreeLoadFailed] = React.useState(false);
    const [worktreeRefreshKey, setWorktreeRefreshKey] = React.useState(0);
    React.useEffect(() => {
        if (!selectedMachineId || !debouncedResolvedSelectedPath) {
            setWorktreeItems([]);
            setWorktreeLoadFailed(false);
            return;
        }
        if (!selectedMachine || !isMachineOnline(selectedMachine)) {
            setWorktreeItems([]);
            setWorktreeLoadFailed(false);
            return;
        }
        let cancelled = false;
        const generation = sync.getAccountGeneration();
        const isCurrent = () => !cancelled && generation !== null && sync.getAccountGeneration() === generation;
        setWorktreeItems([]);
        setWorktreeLoadFailed(false);
        void runSessionActionRequest({
            isCurrent,
            request: () => listWorktrees(selectedMachineId, debouncedResolvedSelectedPath),
        })
            .then((result) => {
                if (result === null || !isCurrent()) return;
                setWorktreeItems(
                    result.map((wt) => ({
                        key: wt.path,
                        label: wt.branch,
                        subtitle: wt.path,
                    })),
                );
            })
            .catch(() => {
                if (!isCurrent()) return;
                setWorktreeItems([]);
                setWorktreeLoadFailed(true);
            });
        return () => {
            cancelled = true;
        };
    }, [debouncedResolvedSelectedPath, selectedMachineId, selectedMachine, worktreeRefreshKey]);

    React.useEffect(() => {
        if (worktreeKey === '__none__' || worktreeKey === '__new__') {
            return;
        }

        if (!worktreeItems.some((item) => item.key === worktreeKey)) {
            setWorktreeKey('__none__');
        }
    }, [worktreeItems, worktreeKey]);

    // Filter available agents based on CLI availability from machine metadata
    const availableAgents = React.useMemo(() => {
        const availability = selectedMachine?.metadata?.cliAvailability;
        return getAvailableNewSessionAgents(availability);
    }, [selectedMachine]);

    // If current agent not available on this machine, switch to first available
    React.useEffect(() => {
        if (!availableAgents.find((a) => a.key === selectedAgent)) {
            setSelectedAgent(availableAgents[0].key);
        }
    }, [availableAgents, selectedAgent, setSelectedAgent]);

    React.useEffect(() => {
        if (shouldClearSelectedCredential(supportedCredentials, selectedCredentialId, selectedAgent)) {
            setSelectedCredentialId(null);
        }
    }, [supportedCredentials, selectedCredentialId, selectedAgent, setSelectedCredentialId]);

    React.useEffect(() => {
        if (selectedAgent !== 'codex') {
            setCodexRuntimeModels(null);
            setCodexModelsLoading(false);
            setCodexModelsFailed(false);
            return;
        }
        if (!selectedMachineId || !resolvedSelectedPath || !selectedMachine || !isMachineOnline(selectedMachine)) {
            setCodexRuntimeModels(null);
            setCodexModelsLoading(false);
            return;
        }

        const controller = new AbortController();
        const generation = sync.getAccountGeneration();
        const credentials = auth.credentials;
        if (generation === null || !credentials) {
            setCodexRuntimeModels(null);
            setCodexModelsLoading(false);
            setCodexModelsFailed(false);
            return;
        }

        const isCurrent = () =>
            !controller.signal.aborted &&
            sync.getAccountGeneration() === generation &&
            sync.getCredentials()?.token === credentials.token;
        let cancelled = false;
        setCodexModelsLoading(true);
        setCodexModelsFailed(false);
        void (async () => {
            let environmentVariables: Record<string, string> | undefined;
            if (selectedCredentialId) {
                environmentVariables = await getCredentialEnvVars(
                    credentials,
                    selectedCredentialId,
                    {
                        machineId: selectedMachineId,
                    },
                    controller.signal,
                );
            }
            if (!isCurrent()) return;
            const catalog = await machineListCodexModels(selectedMachineId, resolvedSelectedPath, environmentVariables);
            if (!isCurrent()) return;
            if (!cancelled) {
                setCodexRuntimeModels(getCodexRuntimeModelModes(catalog.models, t));
            }
        })()
            .catch(() => {
                if (!cancelled && isCurrent()) {
                    setCodexRuntimeModels(null);
                    setCodexModelsFailed(true);
                }
            })
            .finally(() => {
                if (!cancelled && isCurrent()) setCodexModelsLoading(false);
            });

        return () => {
            cancelled = true;
            controller.abort();
        };
    }, [
        auth.credentials,
        codexModelsRefreshKey,
        resolvedSelectedPath,
        selectedAgent,
        selectedCredentialId,
        selectedMachine,
        selectedMachineId,
    ]);

    // Derive options from agent type
    const permissionModes = React.useMemo<PermissionMode[]>(
        () => getHardcodedPermissionModes(selectedAgent, t),
        [selectedAgent],
    );
    const modelModes = React.useMemo<ModelMode[]>(
        () =>
            selectedAgent === 'codex' && codexRuntimeModels
                ? codexRuntimeModels
                : getHardcodedModelModes(selectedAgent, t),
        [codexRuntimeModels, selectedAgent],
    );

    const currentModel = resolveModeSelection(modelModes, draft.modelMode, getDefaultModelKey(selectedAgent));
    const currentModelKey = currentModel?.key ?? 'default';

    const effortLevels = React.useMemo<EffortLevel[]>(
        () => getEffortLevelsForModel(selectedAgent, currentModelKey, t, modelModes),
        [selectedAgent, currentModelKey, modelModes],
    );

    const supportsWorktree = getSupportsWorktree(selectedAgent);
    const showModel = modelModes.length > 1;
    const showEffort = effortLevels.length > 0;
    const showPermission = permissionModes.length > 1;
    const showCredentialRow = shouldShowCredentialSelectorRow(supportedCredentials, selectedAgent);
    const translateSetupCopy = React.useCallback((key: NewSessionSetupCopyKey) => t(key), []);

    React.useEffect(() => {
        if (!supportsWorktree) setWorktreeKey('__none__');
    }, [supportsWorktree]);

    const hasText = prompt.trim().length > 0;

    // Auto collapse config once when user starts typing (mobile only)
    // On desktop (web / Mac Catalyst) the panel stays expanded
    // Also skip collapsing on the initial render when draft text is restored
    const hasCollapsedOnceRef = React.useRef(false);
    const isInitialRef = React.useRef(true);
    const isDesktop = Platform.OS === 'web' || isRunningOnMac();
    React.useEffect(() => {
        if (isInitialRef.current) {
            isInitialRef.current = false;
            return;
        }
        if (isDesktop) return;
        if (hasText && !hasCollapsedOnceRef.current) {
            hasCollapsedOnceRef.current = true;
            LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
            setIsConfigExpanded(false);
        }
    }, [hasText]);

    const toggleConfig = React.useCallback(() => {
        LayoutAnimation.configureNext(LayoutAnimation.Presets.easeInEaseOut);
        setIsConfigExpanded((v) => !v);
    }, []);

    const togglePicker = React.useCallback((type: PickerType) => {
        Keyboard.dismiss();
        setActivePicker((v) => (v === type ? null : type));
    }, []);

    const isOffline = selectedMachine ? !isMachineOnline(selectedMachine) : false;
    const agent = availableAgents.find((a) => a.key === selectedAgent) ?? ALL_AGENTS[0];
    const currentPermission = resolveModeSelection(
        permissionModes,
        draft.permissionMode,
        getInitialPermissionModeKey(selectedAgent),
    );
    const defaultEffortKey =
        getDefaultEffortKeyForModel(selectedAgent, currentModelKey, modelModes) ?? effortLevels[0]?.key ?? '';
    const currentEffort = resolveModeSelection(effortLevels, draft.effortLevel, defaultEffortKey);
    const permissionStyle =
        currentPermission?.key !== 'default' ? getPermissionStyle(currentPermission?.key ?? 'default') : null;

    // Display values
    const machineName = selectedMachine ? getMachineName(selectedMachine) : t('newSession.selectMachine');
    const pathName = trimPathInput(selectedPath)
        ? formatPathRelativeToHome(trimPathInput(selectedPath), selectedHomeDir)
        : '~';
    const worktreeLabel =
        worktreeKey === '__none__'
            ? t('newSession.noWorktree')
            : worktreeKey === '__new__'
              ? t('newSession.newWorktree')
              : worktreeItems.find((wt) => wt.key === worktreeKey)?.label || worktreeKey;
    const selectedAgentCredentials = React.useMemo(
        () => supportedCredentials.filter((c) => c.agent === selectedAgent),
        [supportedCredentials, selectedAgent],
    );
    const credentialLabel = selectedCredentialId
        ? (selectedAgentCredentials.find((c) => c.id === selectedCredentialId)?.label ??
          t('newSession.useHostCredentials'))
        : t('newSession.useHostCredentials');

    const configItems = React.useMemo(
        () =>
            getNewSessionConfigItems({
                machineName,
                machineOnline: !!selectedMachine && isMachineOnline(selectedMachine),
                pathName,
                agentLabel: agent.label,
                modelName: currentModel?.name,
                effortName: currentEffort?.name,
                permissionName: currentPermission?.name,
                credentialLabel: credentialLoadFailed
                    ? `${t('common.unknownError')} · ${t('common.retry')}`
                    : credentialLabel,
                worktreeLabel: worktreeLoadFailed
                    ? `${t('common.unknownError')} · ${t('common.retry')}`
                    : worktreeLabel,
                showModel,
                showEffort,
                showPermission,
                showCredential: showCredentialRow,
                showWorktree: supportsWorktree,
                translate: translateSetupCopy,
            }),
        [
            machineName,
            selectedMachine,
            pathName,
            agent.label,
            currentModel?.name,
            currentEffort?.name,
            currentPermission?.name,
            credentialLoadFailed,
            credentialLabel,
            worktreeLoadFailed,
            worktreeLabel,
            showModel,
            showEffort,
            showPermission,
            showCredentialRow,
            supportsWorktree,
            translateSetupCopy,
        ],
    );
    const primaryConfigItems = React.useMemo(
        () => configItems.filter((item) => item.priority === 'primary'),
        [configItems],
    );
    const advancedConfigItems = React.useMemo(
        () => configItems.filter((item) => item.priority === 'advanced'),
        [configItems],
    );

    const handleConfigItemPress = React.useCallback(
        (key: NewSessionConfigItem['key']) => {
            switch (key) {
                case 'machine':
                    togglePicker('machine');
                    break;
                case 'path':
                    Keyboard.dismiss();
                    router.push('/new/path');
                    break;
                case 'agent':
                    togglePicker('agent');
                    break;
                case 'permission':
                    togglePicker('permission');
                    break;
                case 'credential':
                    togglePicker('credential');
                    break;
                case 'worktree':
                    togglePicker('worktree');
                    break;
            }
        },
        [togglePicker, router],
    );

    // Picker data derived from active picker type
    const pickerData = React.useMemo(() => {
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
    }, [
        activePicker,
        availableAgents,
        selectedAgent,
        modelModes,
        currentModelKey,
        effortLevels,
        currentEffort?.key,
        permissionModes,
        currentPermission?.key,
        machineItems,
        selectedMachineId,
        worktreeKey,
        worktreeItems,
        selectedAgentCredentials,
        selectedCredentialId,
    ]);

    const handlePickerSelect = React.useCallback(
        (key: string) => {
            switch (activePicker) {
                case 'agent': {
                    const choice = availableAgents.find((item) => item.key === key);
                    if (choice && key !== selectedAgent) setSelectedAgent(choice.key);
                    break;
                }
                case 'model':
                    if (modelModes.some((item) => item.key === key)) draft.setModelMode(key);
                    break;
                case 'effort':
                    if (effortLevels.some((item) => item.key === key)) draft.setEffortLevel(key);
                    break;
                case 'permission':
                    if (permissionModes.some((item) => item.key === key)) draft.setPermissionMode(key);
                    break;
                case 'machine':
                    setSelectedMachineId(key);
                    setSelectedPath(null);
                    setWorktreeKey('__none__');
                    setSelectedCredentialId(null);
                    break;
                case 'worktree':
                    setWorktreeKey(key);
                    break;
                case 'credential':
                    if (key === '__add__') {
                        setActivePicker(null);
                        router.push('/settings/credentials/edit');
                        return;
                    }
                    if (key === '__manage__') {
                        setActivePicker(null);
                        router.push('/settings/credentials');
                        return;
                    }
                    setSelectedCredentialId(key === '__host__' ? null : key);
                    break;
            }
            setActivePicker(null);
        },
        [
            activePicker,
            availableAgents,
            selectedAgent,
            setSelectedAgent,
            modelModes,
            effortLevels,
            permissionModes,
            draft,
            router,
            setSelectedPath,
            setSelectedMachineId,
            setWorktreeKey,
            setSelectedCredentialId,
        ],
    );

    const launching = React.useRef(false);
    const createdSession = React.useRef<string | undefined>(undefined);
    // Spawn session handler
    const handleSend = React.useCallback(
        async (approvedNewDirectoryCreation: boolean = false) => {
            if (!selectedMachineId || !selectedMachine) {
                Modal.alert(t('common.error'), t('newSession.selectMachine'));
                return;
            }
            if (!isMachineOnline(selectedMachine)) {
                Modal.alert(t('common.error'), t('newSession.machineOfflineShort'));
                return;
            }

            const generation = sync.getAccountGeneration();
            if (generation === null) return;
            const isCurrent = () => generation !== null && sync.getAccountGeneration() === generation;

            if (launching.current) return;
            launching.current = true;
            setIsSpawning(true);
            try {
                // The draft can outlive a machine change. Revalidate the agent and
                // all dependent options at the launch boundary so a stale Claude
                // selection cannot spawn on a Codex-only machine (or carry over
                // incompatible model/permission values).
                const launchAgent = resolveNewSessionAgent(selectedAgent, selectedMachine.metadata?.cliAvailability);
                const agentChanged = launchAgent !== selectedAgent;
                const launchPermissionModes = agentChanged
                    ? getHardcodedPermissionModes(launchAgent, t)
                    : permissionModes;
                const launchModelModes = agentChanged
                    ? launchAgent === 'codex' && codexRuntimeModels
                        ? codexRuntimeModels
                        : getHardcodedModelModes(launchAgent, t)
                    : modelModes;
                const launchPermission = resolveModeSelection(
                    launchPermissionModes,
                    agentChanged ? null : draft.permissionMode,
                    getInitialPermissionModeKey(launchAgent),
                );
                const launchModel = resolveModeSelection(
                    launchModelModes,
                    agentChanged ? null : draft.modelMode,
                    getDefaultModelKey(launchAgent),
                );
                const launchModelKey = launchModel?.key ?? 'default';
                const launchEffortLevels = getEffortLevelsForModel(launchAgent, launchModelKey, t, launchModelModes);
                const launchDefaultEffortKey =
                    getDefaultEffortKeyForModel(launchAgent, launchModelKey, launchModelModes) ??
                    launchEffortLevels[0]?.key ??
                    '';
                const launchEffort = resolveModeSelection(
                    launchEffortLevels,
                    agentChanged ? null : draft.effortLevel,
                    launchDefaultEffortKey,
                );
                const pathToUse = trimPathInput(selectedPath) || '~';
                const absolutePath = resolveAbsolutePath(pathToUse, selectedMachine.metadata?.homeDir);

                const launchCredentialId = agentChanged ? null : selectedCredentialId;
                const scope = JSON.stringify([getServerUrl(), sync.serverID, sync.anonID]);
                const slot = 'first-launch-v1:' + scope;
                const identity = JSON.stringify([
                    scope,
                    selectedMachineId,
                    absolutePath,
                    launchAgent,
                    launchCredentialId,
                    worktreeKey,
                    prompt.trim(),
                ]);
                // On insecure web origins WebCrypto may be unavailable. Keep the identity in memory only.
                const digest = await digestStringAsync(CryptoDigestAlgorithm.SHA256, identity).catch(() => null);
                if (!isCurrent()) return;
                const launchKey = digest ?? identity;
                const previous = readLaunch(
                    digest ? encryptedOutboxStorage.getString(slot) : createdSession.current,
                    launchKey,
                    Date.now(),
                );
                let spawnDirectory = absolutePath;
                if (previous) {
                    spawnDirectory = previous.directory;
                } else if (worktreeKey === '__new__') {
                    const worktreeResult = await runSessionActionRequest({
                        isCurrent,
                        request: () => createWorktree(selectedMachineId, absolutePath),
                    });
                    if (worktreeResult === null) return;
                    if (!worktreeResult.success) {
                        Modal.alert(t('common.error'), worktreeResult.error || t('newSession.failedToCreateWorktree'));
                        return;
                    }
                    spawnDirectory = worktreeResult.worktreePath;
                } else if (worktreeKey !== '__none__') {
                    // Existing worktree — use its path directly
                    spawnDirectory = worktreeKey;
                }

                // Persist last used settings
                if (!isCurrent()) return;
                sync.applySettings({
                    lastUsedAgent: launchAgent,
                    lastUsedPermissionMode: launchPermission?.key ?? 'default',
                    lastUsedModelMode: launchModelKey,
                });

                if (
                    !previous &&
                    !approvedNewDirectoryCreation &&
                    hasWorkspaceWriter(Object.values(storage.getState().sessions), selectedMachineId, spawnDirectory)
                ) {
                    const proceed = await Modal.confirm(t('status.sharedWorkspace'), t('status.workspaceWarning'));
                    if (!proceed || !isCurrent()) return;
                }

                // Resolve credential env vars if selected
                let credentialEnvVars: Record<string, string> | undefined;
                const credentials = auth.credentials;
                if (launchCredentialId && credentials) {
                    const resolvedCredentialEnvVars = await runSessionActionRequest({
                        isCurrent,
                        request: () =>
                            getCredentialEnvVars(credentials, launchCredentialId, { machineId: selectedMachineId }),
                    });
                    if (resolvedCredentialEnvVars === null) return;
                    credentialEnvVars = resolvedCredentialEnvVars;
                }

                const result = previous
                    ? { type: 'success' as const, sessionId: previous.id }
                    : await runSessionActionRequest({
                          isCurrent,
                          request: () =>
                              machineSpawnNewSession({
                                  machineId: selectedMachineId,
                                  directory: spawnDirectory,
                                  approvedNewDirectoryCreation,
                                  agent: launchAgent,
                                  permissionMode:
                                      launchAgent === 'codex' ? (launchPermission?.key ?? 'default') : undefined,
                                  model:
                                      launchAgent === 'codex' && launchModelKey !== 'default'
                                          ? launchModelKey
                                          : undefined,
                                  environmentVariables: credentialEnvVars,
                              }),
                      });
                if (result === null) return;

                switch (result.type) {
                    case 'success':
                        if (!isCurrent()) return;
                        if (prompt.trim()) {
                            createdSession.current = JSON.stringify({
                                key: launchKey,
                                id: result.sessionId,
                                directory: spawnDirectory,
                                expires: Date.now() + 24 * 60 * 60 * 1000,
                            });
                            if (digest) encryptedOutboxStorage.set(slot, createdSession.current);
                        }
                        {
                            const projectKey = buildProjectKey(selectedMachineId, spawnDirectory);
                            const currentCustomizations = storage.getState().settings.projectCustomizations;
                            const restoredCustomizations = restoreProjectCustomizationForExplicitSession(
                                currentCustomizations,
                                projectKey,
                            );
                            if (restoredCustomizations !== currentCustomizations) {
                                sync.applySettings({ projectCustomizations: restoredCustomizations });
                            }
                        }
                        const refreshed = await runSessionActionRequest({
                            isCurrent,
                            request: () => sync.refreshSessions(),
                        });
                        if (refreshed === null) return;

                        // Set permission mode and model on the session before sending
                        if (!isCurrent()) return;
                        if (!prompt.trim()) {
                            storage
                                .getState()
                                .updateSessionPermissionMode(result.sessionId, launchPermission?.key ?? 'default');
                            storage.getState().updateSessionModelMode(result.sessionId, launchModelKey);
                            if (launchEffort?.key) {
                                storage.getState().updateSessionEffortLevel(result.sessionId, launchEffort.key);
                            }
                        }
                        if (prompt.trim()) {
                            const sent = await deliverFirstPrompt({
                                current: isCurrent,
                                ready: () =>
                                    !!storage.getState().sessions[result.sessionId] &&
                                    !!sync.encryption.getSessionEncryption(result.sessionId),
                                refresh: () => sync.refreshSessions(),
                                send: () => {
                                    const store = storage.getState();
                                    store.updateSessionPermissionMode(
                                        result.sessionId,
                                        launchPermission?.key ?? 'default',
                                    );
                                    store.updateSessionModelMode(result.sessionId, launchModelKey);
                                    if (launchEffort?.key)
                                        store.updateSessionEffortLevel(result.sessionId, launchEffort.key);
                                    return sync.sendMessage(result.sessionId, prompt.trim(), { source: 'new_session' });
                                },
                            });
                            if (!isCurrent()) return;
                            if (!sent) {
                                Modal.alert(t('common.error'), t('status.promptRetained'));
                                return;
                            }
                            if (useNewSessionDraft.getState().input === prompt) setPrompt('');
                        }
                        if (digest && encryptedOutboxStorage.getString(slot) === createdSession.current) {
                            encryptedOutboxStorage.delete(slot);
                        }
                        createdSession.current = undefined;
                        if (!isCurrent()) return;
                        router.back();
                        navigateToSession(result.sessionId);
                        break;
                    case 'requestToApproveDirectoryCreation': {
                        const approved = await Modal.confirm(
                            t('newSession.createDirectory'),
                            t('newSession.createDirectoryMessage', { path: result.directory }),
                            { cancelText: t('common.cancel'), confirmText: t('common.create') },
                        );
                        if (approved && isCurrent()) {
                            launching.current = false;
                            await handleSend(true);
                        }
                        break;
                    }
                    case 'error':
                        if (isCurrent()) Modal.alert(t('common.error'), result.errorMessage);
                        break;
                }
            } catch (error) {
                const errorMessage = error instanceof Error ? error.message : t('newSession.failedToStartSession');
                if (isCurrent()) Modal.alert(t('common.error'), errorMessage);
            } finally {
                launching.current = false;
                if (isCurrent()) setIsSpawning(false);
            }
        },
        [
            selectedMachineId,
            selectedMachine,
            selectedPath,
            selectedAgent,
            prompt,
            router,
            navigateToSession,
            permissionModes,
            modelModes,
            codexRuntimeModels,
            draft.permissionMode,
            draft.modelMode,
            draft.effortLevel,
            worktreeKey,
            selectedCredentialId,
            auth.credentials,
        ],
    );

    const canSend = selectedMachineId && selectedMachine && isMachineOnline(selectedMachine) && !isSpawning;

    const renderConfigItem = React.useCallback(
        (item: NewSessionConfigItem, compact = false) => {
            if (item.key === 'credential' && credentialLoadFailed) {
                return (
                    <NewSessionSetupCard
                        key={item.key}
                        item={item}
                        compact={compact}
                        onPress={() => handleConfigItemPress(item.key)}
                    >
                        <View style={styles.setupChipRow}>
                            <Text
                                style={[styles.setupCardValue, { color: theme.colors.status.disconnected, flex: 1 }]}
                                numberOfLines={1}
                            >
                                {t('common.unknownError')}
                            </Text>
                            <Pressable
                                {...getAccessibleActionProps(t('common.retry'))}
                                onPress={() => {
                                    void loadCredentials();
                                }}
                                style={({ pressed }) => [styles.setupChip, pressed && styles.configRowPressed]}
                            >
                                <Ionicons name="refresh" size={14} color={theme.colors.accent} />
                            </Pressable>
                        </View>
                    </NewSessionSetupCard>
                );
            }

            if (item.key === 'worktree' && worktreeLoadFailed) {
                return (
                    <NewSessionSetupCard
                        key={item.key}
                        item={item}
                        compact={compact}
                        onPress={() => handleConfigItemPress(item.key)}
                    >
                        <View style={styles.setupChipRow}>
                            <Text
                                style={[styles.setupCardValue, { color: theme.colors.status.disconnected, flex: 1 }]}
                                numberOfLines={1}
                            >
                                {t('common.unknownError')}
                            </Text>
                            <Pressable
                                {...getAccessibleActionProps(t('common.retry'))}
                                onPress={() => setWorktreeRefreshKey((value) => value + 1)}
                                style={({ pressed }) => [styles.setupChip, pressed && styles.configRowPressed]}
                            >
                                <Ionicons name="refresh" size={14} color={theme.colors.accent} />
                            </Pressable>
                        </View>
                    </NewSessionSetupCard>
                );
            }

            if (item.key === 'agent') {
                return (
                    <NewSessionSetupCard key={item.key} item={item} compact={compact}>
                        <View style={styles.setupChipRow}>
                            <Pressable
                                {...getAccessibleActionProps(`${t('newSession.setup.agent.title')}: ${agent.label}`)}
                                onPress={() => togglePicker('agent')}
                                style={({ pressed }) => [styles.setupChip, pressed && styles.configRowPressed]}
                            >
                                <RNImage
                                    source={agentIcons[agent.key]}
                                    style={[styles.setupAgentIcon, { tintColor: theme.colors.accent }]}
                                    resizeMode="contain"
                                />
                                <Text
                                    style={[styles.setupChipText, { color: theme.colors.text }]}
                                    adjustsFontSizeToFit
                                    minimumFontScale={0.65}
                                    numberOfLines={1}
                                >
                                    {agent.label}
                                </Text>
                                <Ionicons name="chevron-down" size={11} color={theme.colors.textSecondary} />
                            </Pressable>
                            {showModel && (
                                <Pressable
                                    {...getAccessibleActionProps(
                                        `${t('agentInput.model.title')}: ${currentModel?.name ?? ''}`,
                                    )}
                                    onPress={() => togglePicker('model')}
                                    style={({ pressed }) => [
                                        styles.setupChip,
                                        { flexGrow: 1.65 },
                                        pressed && styles.configRowPressed,
                                    ]}
                                >
                                    <Text
                                        style={[styles.setupChipText, { color: theme.colors.text }]}
                                        adjustsFontSizeToFit
                                        minimumFontScale={0.65}
                                        numberOfLines={1}
                                    >
                                        {currentModel?.name}
                                    </Text>
                                    <Ionicons name="chevron-down" size={11} color={theme.colors.textSecondary} />
                                </Pressable>
                            )}
                            {showEffort && (
                                <Pressable
                                    {...getAccessibleActionProps(
                                        `${t('agentInput.effort.title')}: ${currentEffort?.name ?? ''}`,
                                    )}
                                    onPress={() => togglePicker('effort')}
                                    style={({ pressed }) => [styles.setupChip, pressed && styles.configRowPressed]}
                                >
                                    <Text
                                        style={[styles.setupChipText, { color: theme.colors.text }]}
                                        adjustsFontSizeToFit
                                        minimumFontScale={0.65}
                                        numberOfLines={1}
                                    >
                                        {currentEffort?.name}
                                    </Text>
                                    <Ionicons name="chevron-down" size={11} color={theme.colors.textSecondary} />
                                </Pressable>
                            )}
                        </View>
                        {selectedAgent === 'codex' && codexModelsLoading && (
                            <ActivityIndicator
                                size="small"
                                color={theme.colors.accent}
                                accessibilityLabel={t('common.loading')}
                            />
                        )}
                        {selectedAgent === 'codex' && codexModelsFailed && (
                            <Pressable
                                {...getAccessibleActionProps(`${t('common.unknownError')}. ${t('common.retry')}`)}
                                onPress={() => setCodexModelsRefreshKey((value) => value + 1)}
                                style={({ pressed }) => [
                                    styles.setupChip,
                                    { flex: 0, alignSelf: 'flex-start', minWidth: 44 },
                                    pressed && styles.configRowPressed,
                                ]}
                            >
                                <Ionicons name="refresh" size={14} color={theme.colors.accent} />
                            </Pressable>
                        )}
                    </NewSessionSetupCard>
                );
            }

            return (
                <NewSessionSetupCard
                    key={item.key}
                    item={item}
                    compact={compact}
                    onPress={() => handleConfigItemPress(item.key)}
                />
            );
        },
        [
            agent.key,
            agent.label,
            currentEffort?.name,
            currentModel?.name,
            codexModelsFailed,
            codexModelsLoading,
            togglePicker,
            theme.colors.textSecondary,
            credentialLoadFailed,
            handleConfigItemPress,
            loadCredentials,
            showEffort,
            showModel,
            selectedAgent,
            theme.colors.accent,
            theme.colors.text,
            theme.colors.status.disconnected,
            setWorktreeRefreshKey,
            worktreeLoadFailed,
        ],
    );

    const renderAdvancedPill = React.useCallback(
        (item: NewSessionConfigItem) => {
            const iconName = NEW_SESSION_ITEM_ICONS[item.key];
            const retry =
                item.key === 'credential' && credentialLoadFailed
                    ? () => {
                          void loadCredentials();
                      }
                    : item.key === 'worktree' && worktreeLoadFailed
                      ? () => setWorktreeRefreshKey((value) => value + 1)
                      : null;
            return (
                <Pressable
                    key={item.key}
                    {...getAccessibleActionProps(`${item.title}: ${item.value}`)}
                    onPress={() => {
                        if (retry) {
                            retry();
                            return;
                        }
                        handleConfigItemPress(item.key);
                    }}
                    style={({ pressed }) => [styles.advancedPill, pressed && styles.configRowPressed]}
                >
                    <Ionicons name={iconName} size={14} color={theme.colors.accent} />
                    <Text
                        style={[styles.advancedPillText, { color: theme.colors.text }]}
                        adjustsFontSizeToFit
                        minimumFontScale={0.65}
                        numberOfLines={1}
                    >
                        {item.value}
                    </Text>
                    <Ionicons name={retry ? 'refresh' : 'chevron-down'} size={14} color={theme.colors.textSecondary} />
                </Pressable>
            );
        },
        [
            credentialLoadFailed,
            handleConfigItemPress,
            loadCredentials,
            setWorktreeRefreshKey,
            theme.colors.textSecondary,
            theme.colors.accent,
            theme.colors.text,
            worktreeLoadFailed,
        ],
    );

    // Handle Enter/Cmd+Enter to send on web
    const handleKeyPress = React.useCallback(
        (event: KeyPressEvent): boolean => {
            if (Platform.OS === 'web' && event.key === 'Enter' && !event.shiftKey && agentInputEnterToSend) {
                if (canSend) {
                    handleSend();
                    return true;
                }
            }
            return false;
        },
        [agentInputEnterToSend, canSend, handleSend],
    );

    const composerInputRef = React.useRef<import('@/components/MultiTextInput').MultiTextInputHandle>(null);
    const composerLineHeight = s(MULTI_TEXT_INPUT_LINE_HEIGHT);
    const composerPaddingVertical = Math.max(11, s(COMPOSER_INPUT_VERTICAL_PADDING));
    const sendButtonSize = Math.max(MINIMUM_TAP_TARGET + 2, s(COMPOSER_SEND_BUTTON_SIZE));
    const sendButtonMarginBottom = Math.max(
        0,
        Math.round((composerLineHeight + composerPaddingVertical * 2 - sendButtonSize) / 2),
    );
    const sendButtonHighlightGeometry = getComposerSendButtonHighlightGeometry(s);

    return (
        <KeyboardAvoidingView
            role="main"
            behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
            keyboardVerticalOffset={Platform.OS === 'ios' ? Constants.statusBarHeight + headerHeight : 0}
            style={styles.container}
        >
            <LinearGradient
                pointerEvents="none"
                colors={
                    theme.dark
                        ? ['rgba(255, 255, 255, 0.022)', 'rgba(255, 255, 255, 0)', 'rgba(255, 178, 46, 0.012)']
                        : ['rgba(255, 255, 255, 0.76)', 'rgba(232, 241, 244, 0.42)', 'rgba(217, 144, 18, 0.024)']
                }
                start={{ x: 0.03, y: 0 }}
                end={{ x: 0.98, y: 1 }}
                style={styles.backgroundTexture}
            />
            {!theme.dark && (
                <>
                    <View pointerEvents="none" style={[styles.backgroundSheen, { top: '18%', left: '-6%' }]} />
                    <View
                        pointerEvents="none"
                        style={[styles.backgroundSheen, { top: '74%', right: '-16%', opacity: 0.44 }]}
                    />
                </>
            )}
            <View style={styles.inner}>
                {Platform.OS === 'web' && (
                    <Text role="heading" aria-level={1} style={styles.screenReaderHeading}>
                        {t('newSession.title')}
                    </Text>
                )}
                <ScrollView
                    style={styles.contentScroll}
                    contentContainerStyle={[
                        styles.contentScrollContent,
                        {
                            paddingHorizontal: s(12),
                            paddingBottom: s(18),
                            paddingTop: Platform.OS === 'web' ? s(72) : s(12),
                        },
                    ]}
                    keyboardShouldPersistTaps="handled"
                    showsVerticalScrollIndicator={false}
                >
                    <View style={[styles.contentColumn, { gap: s(8) }]}>
                        {/* Config box */}
                        <GlassSurface
                            tone="floating"
                            style={[
                                styles.configBox,
                                {
                                    borderRadius: Platform.select({ default: s(16), android: s(20) }),
                                    paddingVertical: s(10),
                                    paddingHorizontal: s(10),
                                },
                            ]}
                        >
                            {isConfigExpanded ? (
                                <>
                                    <View
                                        style={[
                                            styles.setupHeader,
                                            { gap: s(8), paddingHorizontal: s(4), paddingBottom: s(8) },
                                        ]}
                                    >
                                        <View style={{ flex: 1 }}>
                                            <Text
                                                style={[
                                                    styles.setupTitle,
                                                    { color: theme.colors.text, fontSize: s(18), lineHeight: s(23) },
                                                ]}
                                            >
                                                {t('newSession.setupTitle')}
                                            </Text>
                                            <Text
                                                style={[
                                                    styles.setupSubtitle,
                                                    {
                                                        color: theme.colors.textSecondary,
                                                        fontSize: s(13),
                                                        lineHeight: s(18),
                                                        marginTop: s(2),
                                                    },
                                                ]}
                                                numberOfLines={2}
                                            >
                                                {t('newSession.setupSubtitle')}
                                            </Text>
                                        </View>
                                        <Pressable
                                            {...getAccessibleActionProps(t('newSession.setupTitle'), {
                                                expanded: true,
                                            })}
                                            onPress={toggleConfig}
                                            hitSlop={{ top: s(8), bottom: s(8), left: s(8), right: s(8) }}
                                            style={(p) => [
                                                styles.collapseToggle,
                                                { paddingHorizontal: s(12), paddingVertical: s(10) },
                                                p.pressed && styles.configRowPressed,
                                            ]}
                                        >
                                            <Ionicons
                                                name="chevron-up"
                                                size={s(16)}
                                                color={theme.colors.textSecondary}
                                            />
                                        </Pressable>
                                    </View>

                                    <View style={[styles.setupGrid, { gap: s(7) }]}>
                                        {primaryConfigItems.map((item) => renderConfigItem(item, true))}
                                    </View>

                                    {advancedConfigItems.length > 0 && (
                                        <View
                                            style={[
                                                styles.advancedPanel,
                                                {
                                                    marginTop: s(9),
                                                    borderRadius: s(14),
                                                },
                                            ]}
                                        >
                                            <View style={styles.advancedHeader}>
                                                <View style={[styles.advancedTitleRow, { gap: s(7) }]}>
                                                    <Ionicons
                                                        name="options-outline"
                                                        size={s(15)}
                                                        color={theme.colors.accent}
                                                    />
                                                    <Text
                                                        style={[
                                                            styles.advancedTitle,
                                                            {
                                                                color: theme.colors.text,
                                                                fontSize: s(13),
                                                                lineHeight: s(17),
                                                            },
                                                        ]}
                                                    >
                                                        {t('newSession.advancedSettings')}
                                                    </Text>
                                                </View>
                                            </View>
                                            <View style={styles.advancedPillRow}>
                                                {advancedConfigItems.map(renderAdvancedPill)}
                                            </View>
                                        </View>
                                    )}
                                    {isOffline && (
                                        <View
                                            style={[
                                                styles.offlineHelp,
                                                {
                                                    gap: s(8),
                                                    paddingHorizontal: s(12),
                                                    paddingVertical: s(10),
                                                    borderRadius: s(12),
                                                },
                                            ]}
                                        >
                                            <Ionicons
                                                name="cloud-offline-outline"
                                                size={s(14)}
                                                color={theme.colors.status.disconnected}
                                            />
                                            <View style={{ flex: 1 }}>
                                                <Text
                                                    style={[
                                                        styles.offlineHelpTitle,
                                                        {
                                                            color: theme.colors.status.disconnected,
                                                            fontSize: s(13),
                                                            marginBottom: s(4),
                                                        },
                                                    ]}
                                                >
                                                    {t('newSession.machineOffline')}
                                                </Text>
                                                <Text
                                                    style={[
                                                        styles.offlineHelpText,
                                                        {
                                                            color: theme.colors.textSecondary,
                                                            fontSize: s(12),
                                                            lineHeight: s(18),
                                                        },
                                                    ]}
                                                >
                                                    {t('machine.offlineHelp')}
                                                    {'\n'}
                                                    {t('newSession.switchMachinesHint')}
                                                </Text>
                                            </View>
                                        </View>
                                    )}
                                </>
                            ) : (
                                /* Collapsed: path row + icons row + optional offline warning */
                                <>
                                    {/* Path row with expand chevron */}
                                    <View style={styles.configRowWithToggle}>
                                        <Pressable
                                            style={(p) => [
                                                styles.collapsedRow,
                                                {
                                                    flex: 1,
                                                    gap: s(8),
                                                    paddingHorizontal: s(12),
                                                    paddingVertical: s(10),
                                                    borderRadius: s(12),
                                                },
                                                p.pressed && styles.configRowPressed,
                                            ]}
                                            onPress={() => {
                                                Keyboard.dismiss();
                                                router.push('/new/path');
                                            }}
                                            accessibilityRole="button"
                                            accessibilityLabel={t('newSession.browseFolderAccessibility', {
                                                folder: pathName,
                                            })}
                                        >
                                            <Ionicons
                                                name="folder-outline"
                                                size={s(15)}
                                                color={theme.colors.textSecondary}
                                            />
                                            <Text
                                                style={[styles.configLabel, { flex: 1, fontSize: s(14) }]}
                                                numberOfLines={1}
                                            >
                                                {pathName}
                                            </Text>
                                        </Pressable>
                                        <Pressable
                                            {...getAccessibleActionProps(t('newSession.setupTitle'), {
                                                expanded: false,
                                            })}
                                            onPress={toggleConfig}
                                            hitSlop={{ top: s(8), bottom: s(8), left: s(8), right: s(8) }}
                                            style={(p) => [
                                                styles.collapseToggle,
                                                { paddingHorizontal: s(12), paddingVertical: s(10) },
                                                p.pressed && styles.configRowPressed,
                                            ]}
                                        >
                                            <Ionicons
                                                name="chevron-down"
                                                size={s(16)}
                                                color={theme.colors.textSecondary}
                                            />
                                        </Pressable>
                                    </View>

                                    {/* Tappable icons row: machine, agent, permission, worktree */}
                                    <View
                                        style={[
                                            styles.collapsedIconsRow,
                                            { gap: s(2), paddingHorizontal: s(4), paddingBottom: s(8) },
                                        ]}
                                    >
                                        {/* Machine */}
                                        <Pressable
                                            onPress={() => togglePicker('machine')}
                                            hitSlop={{ top: s(4), bottom: s(4), left: s(4), right: s(4) }}
                                            style={(p) => [
                                                styles.collapsedIconButton,
                                                { borderRadius: s(8) },
                                                p.pressed && styles.configRowPressed,
                                            ]}
                                            accessibilityRole="button"
                                            accessibilityLabel={t('newSession.selectMachineAccessibility', {
                                                machine: machineName,
                                            })}
                                        >
                                            <Ionicons
                                                name="desktop-outline"
                                                size={s(14)}
                                                color={
                                                    isOffline
                                                        ? theme.colors.status.disconnected
                                                        : theme.colors.textSecondary
                                                }
                                            />
                                        </Pressable>

                                        {/* Agent */}
                                        <Pressable
                                            onPress={() => togglePicker('agent')}
                                            hitSlop={{ top: s(4), bottom: s(4), left: s(4), right: s(4) }}
                                            style={(p) => [
                                                styles.collapsedIconButton,
                                                { borderRadius: s(8) },
                                                p.pressed && styles.configRowPressed,
                                            ]}
                                            accessibilityRole="button"
                                            accessibilityLabel={t('newSession.switchAgentAccessibility', {
                                                agent: agent.label,
                                            })}
                                        >
                                            <RNImage
                                                source={agentIcons[agent.key]}
                                                style={[
                                                    styles.collapsedAgentIcon,
                                                    {
                                                        tintColor: theme.colors.textSecondary,
                                                        width: s(14),
                                                        height: s(14),
                                                    },
                                                ]}
                                                resizeMode="contain"
                                            />
                                        </Pressable>

                                        {/* Permission */}
                                        {showPermission && (
                                            <Pressable
                                                onPress={() => togglePicker('permission')}
                                                hitSlop={{ top: s(4), bottom: s(4), left: s(4), right: s(4) }}
                                                style={(p) => [
                                                    styles.collapsedIconButton,
                                                    { borderRadius: s(8) },
                                                    p.pressed && styles.configRowPressed,
                                                ]}
                                                accessibilityRole="button"
                                                accessibilityLabel={t('newSession.switchPermissionAccessibility', {
                                                    mode: currentPermission?.name ?? 'default',
                                                })}
                                            >
                                                <Ionicons
                                                    name={permissionStyle?.icon ?? 'shield-outline'}
                                                    size={s(14)}
                                                    color={permissionStyle?.color ?? theme.colors.textSecondary}
                                                />
                                            </Pressable>
                                        )}

                                        {/* Worktree */}
                                        {supportsWorktree && (
                                            <Pressable
                                                onPress={() => togglePicker('worktree')}
                                                hitSlop={{ top: s(4), bottom: s(4), left: s(4), right: s(4) }}
                                                style={(p) => [
                                                    styles.collapsedIconButton,
                                                    { borderRadius: s(8) },
                                                    p.pressed && styles.configRowPressed,
                                                ]}
                                                accessibilityRole="button"
                                                accessibilityLabel={t('newSession.selectWorktreeAccessibility', {
                                                    worktree: worktreeLabel,
                                                })}
                                            >
                                                <Octicons
                                                    name="git-branch"
                                                    size={s(14)}
                                                    color={theme.colors.textSecondary}
                                                />
                                            </Pressable>
                                        )}
                                    </View>

                                    {/* Offline warning in collapsed state */}
                                    {isOffline && (
                                        <View
                                            style={[
                                                styles.offlineHelp,
                                                {
                                                    gap: s(8),
                                                    paddingHorizontal: s(12),
                                                    paddingVertical: s(10),
                                                    borderRadius: s(12),
                                                },
                                            ]}
                                        >
                                            <Ionicons
                                                name="cloud-offline-outline"
                                                size={s(14)}
                                                color={theme.colors.status.disconnected}
                                            />
                                            <View style={{ flex: 1 }}>
                                                <Text
                                                    style={[
                                                        styles.offlineHelpTitle,
                                                        {
                                                            color: theme.colors.status.disconnected,
                                                            fontSize: s(13),
                                                            marginBottom: s(4),
                                                        },
                                                    ]}
                                                >
                                                    {t('newSession.machineOffline')}
                                                </Text>
                                                <Text
                                                    style={[
                                                        styles.offlineHelpText,
                                                        {
                                                            color: theme.colors.textSecondary,
                                                            fontSize: s(12),
                                                            lineHeight: s(18),
                                                        },
                                                    ]}
                                                >
                                                    {t('machine.offlineHelp')}
                                                    {'\n'}
                                                    {t('newSession.switchMachinesHint')}
                                                </Text>
                                            </View>
                                        </View>
                                    )}
                                </>
                            )}
                        </GlassSurface>
                    </View>
                </ScrollView>

                {pickerData && (
                    <ChoiceSheet title={pickerData.title} onDismiss={() => setActivePicker(null)}>
                        <PickerContent key={activePicker} {...pickerData} onSelect={handlePickerSelect} />
                    </ChoiceSheet>
                )}

                <View style={[styles.inputDock, { paddingHorizontal: s(12), gap: s(8) }]}>
                    {isSpawning && (
                        <View
                            style={[
                                styles.creationStatus,
                                {
                                    gap: s(10),
                                    paddingHorizontal: s(12),
                                    paddingVertical: s(10),
                                },
                            ]}
                        >
                            <ActivityIndicator size="small" color={theme.colors.accent} />
                            <View style={styles.creationStatusText}>
                                <Text
                                    style={[
                                        styles.creationStatusTitle,
                                        { color: theme.colors.text, fontSize: s(13), lineHeight: s(17) },
                                    ]}
                                    numberOfLines={1}
                                >
                                    {t('newSession.creatingSession')}
                                </Text>
                                <Text
                                    style={[
                                        styles.creationStatusSubtitle,
                                        { color: theme.colors.textSecondary, fontSize: s(12), lineHeight: s(16) },
                                    ]}
                                    numberOfLines={2}
                                >
                                    {t('newSession.creatingSessionDescription')}
                                </Text>
                            </View>
                        </View>
                    )}
                    {/* Input box */}
                    <GlassSurface
                        tone="raised"
                        style={[
                            styles.inputBox,
                            {
                                borderRadius: Platform.select({ default: s(16), android: s(20) }),
                                paddingVertical: s(2),
                                paddingHorizontal: s(8),
                            },
                        ]}
                    >
                        <View
                            style={[
                                styles.inputField,
                                {
                                    paddingLeft: s(8),
                                    paddingRight: s(4),
                                    paddingVertical: s(4),
                                    minHeight: s(40),
                                    gap: s(8),
                                },
                            ]}
                        >
                            <View style={{ flex: 1 }}>
                                <MultiTextInput
                                    ref={composerInputRef}
                                    value={prompt}
                                    onChangeText={setPrompt}
                                    placeholder={t('session.newSessionPlaceholder')}
                                    lineHeight={composerLineHeight}
                                    paddingTop={composerPaddingVertical}
                                    paddingBottom={composerPaddingVertical}
                                    maxHeight={s(240)}
                                    onKeyPress={handleKeyPress}
                                />
                            </View>
                            <View
                                style={[
                                    styles.sendButton,
                                    canSend || isSpawning
                                        ? {
                                              backgroundColor: theme.colors.accent,
                                              borderColor: amberButtonVisuals.borderColor,
                                              shadowColor: amberButtonVisuals.shadowColor,
                                              shadowOpacity: theme.dark ? 0.34 : 0.24,
                                          }
                                        : styles.sendButtonInactive,
                                    {
                                        width: sendButtonSize,
                                        height: sendButtonSize,
                                        borderRadius: sendButtonSize / 2,
                                        marginBottom: sendButtonMarginBottom,
                                    },
                                ]}
                            >
                                <Pressable
                                    style={(p) => [styles.sendButtonPressable, p.pressed && styles.sendButtonPressed]}
                                    disabled={!canSend}
                                    onPress={() => handleSend()}
                                    accessibilityRole="button"
                                    accessibilityLabel={
                                        isSpawning ? t('newSession.creatingSession') : t('newSession.title')
                                    }
                                    accessibilityState={{ disabled: !canSend, busy: isSpawning }}
                                >
                                    {(canSend || isSpawning) && (
                                        <>
                                            <LinearGradient
                                                colors={amberButtonVisuals.colors}
                                                start={{ x: 0.12, y: 0 }}
                                                end={{ x: 0.9, y: 1 }}
                                                style={styles.sendButtonGradient}
                                            />
                                            <View
                                                style={[
                                                    styles.sendButtonHighlight,
                                                    sendButtonHighlightGeometry.primary,
                                                    {
                                                        backgroundColor: amberButtonVisuals.highlightColor,
                                                    },
                                                ]}
                                            />
                                            <View
                                                style={[
                                                    styles.sendButtonSecondaryHighlight,
                                                    sendButtonHighlightGeometry.secondary,
                                                    {
                                                        backgroundColor: amberButtonVisuals.secondaryHighlightColor,
                                                    },
                                                ]}
                                            />
                                        </>
                                    )}
                                    {isSpawning ? (
                                        <ActivityIndicator size="small" color={theme.colors.button.primary.tint} />
                                    ) : (
                                        <Ionicons
                                            name={canSend ? 'paper-plane' : 'paper-plane-outline'}
                                            size={s(18)}
                                            color={theme.colors.button.primary.tint}
                                            style={styles.sendButtonIcon}
                                        />
                                    )}
                                </Pressable>
                            </View>
                        </View>
                    </GlassSurface>
                </View>

                <View style={{ height: Math.max(s(16), safeArea.bottom) }} />
            </View>
        </KeyboardAvoidingView>
    );
}

const WORKTREE_FIXED_ITEMS: PickerItem[] = [
    { key: '__none__', label: t('newSession.noWorktree') },
    { key: '__new__', label: t('newSession.newWorktree') },
];

export default React.memo(NewSessionScreen);
