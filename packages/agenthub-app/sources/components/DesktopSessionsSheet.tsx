import { KeyboardAvoidingView, useKeyboardState } from 'react-native-keyboard-controller';
import { useDesktopTitles } from '@/hooks/useDesktopTitles';
import React from 'react';
import { ActivityIndicator, FlatList, useWindowDimensions, Modal, Pressable, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import Ionicons from '@expo/vector-icons/Ionicons';
import { DesktopPreviewPane } from './DesktopPreviewPane';
import { Typography } from '@/constants/Typography';
import { getCurrentLanguage, t } from '@/text';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { machineSpawnNewSession } from '@/sync/ops';
import { storage, useMachine, type ProjectGroupData, type SessionRowData } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { AgentHubError } from '@/utils/errors';
import { connectOfficialCodexSession, DesktopSessionUnavailable } from './connectOfficialCodexSession';
import { getSessionRowActionMenuKind, OFFICIAL_CANDIDATE_ACTION_LABEL_KEYS } from './sessionRowActions';
import { getAgentLabelChipVisuals, getSessionSurfaces } from './sessionListVisuals';

type Props = {
    project: ProjectGroupData;
    onClose: () => void;
    onHide: (row: SessionRowData) => Promise<void>;
};

function actionError(error: unknown) {
    if (error instanceof DesktopSessionUnavailable) {
        return error.reason === 'directory'
            ? t('sessionInfo.resumeSessionUnexpectedDirectoryPrompt')
            : t('errors.sessionNotFound');
    }
    return error instanceof AgentHubError ? error.message : t('common.unknownError');
}

export function DesktopSessionsSheet({ project, onClose, onHide }: Props) {
    const { theme } = useUnistyles();
    const insets = useSafeAreaInsets();
    const navigate = useNavigateToSession();
    const machine = useMachine(project.machineId);
    const [generation] = React.useState(() => sync.getAccountGeneration());
    const rows = useDesktopTitles(project.officialCodexThreads, generation, !!machine?.active);
    const [selectedId, select] = React.useState<string | null>(null);
    const [previewRow, setPreviewRow] = React.useState<SessionRowData | null>(null);
    const keyboard = useKeyboardState();
    const { height } = useWindowDimensions();
    const typing = !!previewRow && keyboard.isVisible;
    const compact = typing && height - keyboard.height < 320;
    const claiming = React.useRef(false);
    const selected = rows.find((row) => row.id === selectedId);
    const [confirmHide, setConfirmHide] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    const running = React.useRef(false);
    const open = React.useRef(true);
    const dateFormat = React.useMemo(
        () =>
            new Intl.DateTimeFormat(getCurrentLanguage(), {
                year: 'numeric',
                month: 'short',
                day: 'numeric',
                hour: '2-digit',
                minute: '2-digit',
            }),
        [],
    );
    const close = React.useCallback(() => {
        if (claiming.current) return;
        open.current = false;
        onClose();
    }, [onClose]);
    React.useEffect(() => {
        open.current = true;
        return () => {
            open.current = false;
        };
    }, []);
    React.useEffect(() => {
        if (!rows.length && !busy && !error && !previewRow) close();
        if (!selected) {
            select(null);
            setConfirmHide(false);
        }
    }, [rows.length, selected, close, busy, error, previewRow]);

    async function run(action: 'connect' | 'hide') {
        const isCurrent = () => open.current && generation !== null && sync.getAccountGeneration() === generation;
        if (!selected || running.current || !isCurrent()) return;
        if (!machine?.active) {
            setError(t('sessionInfo.resumeSessionMachineOffline'));
            return;
        }
        if (
            getSessionRowActionMenuKind(selected) !== 'official' ||
            selected.machineId !== project.machineId ||
            !selected.path ||
            !(selected.source === 'official-claude' ? selected.claudeSessionId : selected.codexThreadId)
        ) {
            setError(t('errors.sessionNotFound'));
            return;
        }
        if (action === 'connect' && selected.desktopPreview && !selected.previewSessionId) {
            setPreviewRow(selected);
            return;
        }
        running.current = true;
        setBusy(true);
        setError(null);
        try {
            if (action === 'hide') {
                if (confirmHide && !selected.previewSessionId) await onHide(selected);
                return;
            }
            await connectOfficialCodexSession({
                session: selected,
                isCurrent,
                spawnSession: machineSpawnNewSession,
                ensureSessionLoaded: sync.ensureSessionLoaded,
                onSessionVisible: sync.onSessionVisible,
                startOfficialResumeSession: storage.getState().startOfficialResumeSession,
                navigateToSession: (id) => {
                    close();
                    navigate(id);
                },
            });
        } catch (e) {
            if (isCurrent()) setError(actionError(e));
        } finally {
            running.current = false;
            if (open.current) setBusy(false);
        }
    }

    return (
        <Modal visible transparent animationType="fade" onRequestClose={close}>
            <KeyboardAvoidingView automaticOffset behavior="padding" style={styles.backdrop}>
                <Pressable style={StyleSheet.absoluteFill} onPress={close} accessible={false} />
                <View
                    accessibilityViewIsModal
                    aria-modal
                    role="dialog"
                    accessibilityLabel={project.displayName}
                    style={[
                        styles.sheet,
                        typing && { maxHeight: '100%' },
                        { paddingBottom: typing ? 8 : Math.max(12, insets.bottom) },
                    ]}
                >
                    {!compact && (
                        <View style={styles.header}>
                            <View style={styles.copy}>
                                <Text style={styles.title} numberOfLines={1}>
                                    {project.displayName}
                                </Text>
                                <Text style={styles.detail}>
                                    {t('project.computerSessions')} · {rows.length}
                                </Text>
                            </View>
                            <Pressable
                                accessibilityRole="button"
                                accessibilityLabel={t('common.close')}
                                style={styles.close}
                                onPress={close}
                            >
                                <Ionicons name="close" size={22} color={theme.colors.textSecondary} />
                            </Pressable>
                        </View>
                    )}
                    {previewRow ? (
                        <DesktopPreviewPane
                            row={previewRow}
                            compact={compact}
                            generation={generation}
                            lock={(value) => {
                                claiming.current = value;
                            }}
                            onBack={() => setPreviewRow(null)}
                            onOpen={(id) => {
                                claiming.current = false;
                                close();
                                navigate(id);
                            }}
                        />
                    ) : (
                        <>
                            <FlatList
                                data={rows}
                                extraData={selectedId}
                                keyExtractor={(item) => item.id}
                                keyboardShouldPersistTaps="handled"
                                style={styles.list}
                                renderItem={({ item }) => {
                                    const active = item.id === selectedId;
                                    const claude = item.source === 'official-claude';
                                    const badge = getAgentLabelChipVisuals(theme, claude ? 'claude' : 'codex');
                                    const provider = claude ? 'Claude Code' : 'Codex';
                                    const when = item.activeAt ? dateFormat.format(item.activeAt) : '';
                                    return (
                                        <Pressable
                                            accessibilityRole="button"
                                            accessibilityLabel={[item.name, provider, when].filter(Boolean).join(', ')}
                                            accessibilityState={{ selected: active, disabled: busy }}
                                            disabled={busy}
                                            style={[styles.row, active && styles.active]}
                                            onPress={() => {
                                                select(active ? null : item.id);
                                                setConfirmHide(false);
                                                setError(null);
                                            }}
                                        >
                                            <View style={styles.copy}>
                                                <Text style={styles.name} numberOfLines={active ? 5 : 2}>
                                                    {item.name}
                                                </Text>
                                                <View style={styles.metadata}>
                                                    <Text
                                                        style={[
                                                            styles.badge,
                                                            {
                                                                backgroundColor: badge.backgroundColor,
                                                                color: badge.textColor,
                                                            },
                                                        ]}
                                                    >
                                                        {provider}
                                                    </Text>
                                                    <Text style={styles.detail}>{when}</Text>
                                                </View>
                                            </View>
                                            <Ionicons
                                                name={active ? 'checkmark-circle' : 'ellipse-outline'}
                                                size={20}
                                                color={active ? theme.colors.accent : theme.colors.textSecondary}
                                            />
                                        </Pressable>
                                    );
                                }}
                            />
                            {error && (
                                <Text accessibilityRole="alert" style={styles.error}>
                                    {error}
                                </Text>
                            )}
                            {selected && (
                                <View style={styles.footer}>
                                    {busy ? (
                                        <ActivityIndicator
                                            accessibilityLabel={t('common.loading')}
                                            color={theme.colors.accent}
                                        />
                                    ) : confirmHide ? (
                                        <>
                                            <Pressable
                                                accessibilityRole="button"
                                                style={styles.action}
                                                onPress={() => setConfirmHide(false)}
                                            >
                                                <Text style={styles.name}>{t('common.cancel')}</Text>
                                            </Pressable>
                                            <Pressable
                                                accessibilityRole="button"
                                                style={styles.action}
                                                onPress={() => void run('hide')}
                                            >
                                                <Text style={styles.error}>
                                                    {t('common.ok')} ·{' '}
                                                    {t(OFFICIAL_CANDIDATE_ACTION_LABEL_KEYS.removeFromWorkbench)}
                                                </Text>
                                            </Pressable>
                                        </>
                                    ) : (
                                        <>
                                            {!selected.previewSessionId && (
                                                <Pressable
                                                    accessibilityRole="button"
                                                    style={styles.action}
                                                    onPress={() => setConfirmHide(true)}
                                                >
                                                    <Text style={styles.secondary}>
                                                        {t(OFFICIAL_CANDIDATE_ACTION_LABEL_KEYS.removeFromWorkbench)}
                                                    </Text>
                                                </Pressable>
                                            )}
                                            <Pressable
                                                accessibilityRole="button"
                                                style={[styles.action, styles.primary]}
                                                onPress={() => void run('connect')}
                                            >
                                                <Text style={styles.primaryText}>
                                                    {selected.previewSessionId
                                                        ? t('common.continue')
                                                        : selected.desktopPreview
                                                          ? t('files.preview')
                                                          : t(OFFICIAL_CANDIDATE_ACTION_LABEL_KEYS.takeOver)}
                                                </Text>
                                            </Pressable>
                                        </>
                                    )}
                                </View>
                            )}
                        </>
                    )}
                </View>
            </KeyboardAvoidingView>
        </Modal>
    );
}

const styles = StyleSheet.create((theme) => ({
    backdrop: { flex: 1, justifyContent: 'flex-end', alignItems: 'center', backgroundColor: 'rgba(5,10,17,0.42)' },
    sheet: {
        width: '100%',
        maxWidth: 560,
        maxHeight: '82%',
        flexShrink: 1,
        borderTopLeftRadius: 22,
        borderTopRightRadius: 22,
        overflow: 'hidden',
        backgroundColor: getSessionSurfaces(theme).card,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: getSessionSurfaces(theme).heading,
        paddingLeft: 20,
        paddingRight: 8,
        paddingVertical: 12,
    },
    copy: { flex: 1, minWidth: 0, gap: 5 },
    title: { fontSize: 18, color: theme.colors.text, ...Typography.default('semiBold') },
    close: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center' },
    list: { flexGrow: 0, flexShrink: 1 },
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 20,
        paddingVertical: 13,
        gap: 12,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    active: { backgroundColor: theme.colors.accentSoft },
    name: { fontSize: 15, color: theme.colors.text, ...Typography.default('regular') },
    metadata: { flexDirection: 'row', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
    badge: {
        fontSize: 11,
        paddingHorizontal: 8,
        paddingVertical: 2,
        borderRadius: 8,
        overflow: 'hidden',
        ...Typography.default('semiBold'),
    },
    detail: { fontSize: 12, color: theme.colors.textSecondary },
    footer: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        minHeight: 64,
        paddingHorizontal: 16,
        paddingTop: 8,
        gap: 10,
    },
    action: { flex: 1, minHeight: 44, padding: 8, alignItems: 'center', justifyContent: 'center', borderRadius: 12 },
    secondary: { fontSize: 14, color: theme.colors.textSecondary },
    primary: { backgroundColor: '#FFBF48' },
    primaryText: { fontSize: 15, color: '#291A07', ...Typography.default('semiBold') },
    error: { padding: 8, color: theme.colors.textDestructive, textAlign: 'center' },
}));
