import { MarkdownView } from './markdown/MarkdownView';
import React from 'react';
import { ActivityIndicator, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { getCurrentLanguage, t } from '@/text';
import { ChoiceSheet } from './ChoiceSheet';
import { machineListCodexModels } from '@/sync/ops';
import { getCodexRuntimeModelModes, type ModelMode } from './modelModeOptions';
import { resolveSessionModes, type SessionModes } from '@/sync/sessionModes';
import { apiSocket } from '@/sync/apiSocket';
import { sync } from '@/sync/sync';
import { storage, useMachine, type SessionRowData } from '@/sync/storage';
import {
    sendDesktopPrompt,
    type DesktopPreview,
    type DesktopSource,
    type TakeoverFailure,
} from '@/sync/desktopTakeover';
import { Typography } from '@/constants/Typography';

const labels = {
    'zh-Hans': {
        refresh: '刷新',
        modes: '接管设置与电脑端可用选项不一致，消息未发送。请重新选择。',
        hint: '仅预览最近的文字消息。发送时接管原会话。',
        busy: '电脑端可能仍在运行，请等待本轮结束后刷新。',
        changed: '电脑端有新内容，请刷新并核对后再发送。',
        unavailable: '暂时无法确认原会话，请刷新后重试。',
        uncertain: '尚未确认发送结果，请先核对会话，避免重复发送。',
        denied: '未取得会话控制权，消息未发送。',
        unsent: '消息未发送，请检查连接。',
        cancelled: '操作已取消。',
    },
    'zh-Hant': {
        refresh: '重新整理',
        modes: '接管設定與電腦端可用選項不符，訊息未傳送。請重新選擇。',
        hint: '僅預覽最近的文字訊息。傳送時接管原對話。',
        busy: '電腦端可能仍在執行，請等待結束後重新整理。',
        changed: '電腦端有新內容，請重新整理並確認。',
        unavailable: '暫時無法確認原對話，請重新整理。',
        uncertain: '傳送結果未確認，請先檢查對話，避免重複傳送。',
        denied: '未取得控制權，訊息未傳送。',
        unsent: '訊息未傳送，請檢查連線。',
        cancelled: '操作已取消。',
    },
    en: {
        refresh: 'Refresh',
        modes: 'The desktop does not support these settings. Message not sent. Choose again.',
        hint: 'Preview recent text. Sending continues the original session.',
        busy: 'The desktop may still be working. Refresh after the turn ends.',
        changed: 'The session changed. Refresh and review it before sending.',
        unavailable: 'Unable to verify the original session. Refresh to try again.',
        uncertain: 'Delivery unconfirmed. Check the session before retrying.',
        denied: 'Session control unavailable. Message not sent.',
        unsent: 'Message not sent. Check your connection.',
        cancelled: 'Cancelled.',
    },
};

type Props = {
    row: SessionRowData;
    compact: boolean;
    generation: number | null;
    onBack: () => void;
    onOpen: (id: string) => void;
    lock: (value: boolean) => void;
};
export function DesktopPreviewPane({ row, compact, generation, onBack, onOpen, lock }: Props) {
    const { theme } = useUnistyles();
    const locale = getCurrentLanguage();
    const copy = locale === 'zh-Hans' || locale === 'zh-Hant' ? labels[locale] : labels.en;
    const machineId = row.machineId!;
    const online = useMachine(machineId)?.active;
    const source = React.useMemo<DesktopSource>(
        () => ({
            provider: row.source === 'official-claude' ? 'claude' : 'codex',
            id: row.source === 'official-claude' ? row.claudeSessionId! : row.codexThreadId!,
            cwd: row.path!,
        }),
        [row],
    );
    const [preview, setPreview] = React.useState<DesktopPreview | null>(null);
    const [failure, setFailure] = React.useState<TakeoverFailure | null>(null);
    const [draft, setDraft] = React.useState('');
    const [sending, setSending] = React.useState(false);
    const [reload, refresh] = React.useReducer((n) => n + 1, 0);
    const running = React.useRef(false);
    const mounted = React.useRef(false);
    const current = React.useCallback(
        () => mounted.current && generation !== null && sync.getAccountGeneration() === generation,
        [generation],
    );
    const [selection, select] = React.useState<SessionModes>({
        permissionMode: 'default',
        modelMode: 'default',
        effortLevel: 'medium',
    });
    const [catalog, setCatalog] = React.useState<ModelMode[]>();
    const [picker, openPicker] = React.useState<keyof SessionModes | null>(null);
    const [loadingModels, setLoadingModels] = React.useState(false);
    const resolved = resolveSessionModes(
        { ...selection, metadata: { host: machineId, path: source.cwd, flavor: source.provider } },
        t,
        catalog,
    );
    const controls = [
        {
            key: 'permissionMode',
            title: t('agentInput.permissionMode.title'),
            options: resolved.availableModes,
            value: resolved.permissionMode,
        },
        {
            key: 'modelMode',
            title: t('agentInput.model.title'),
            options: resolved.availableModels,
            value: resolved.modelMode,
        },
        {
            key: 'effortLevel',
            title: t('agentInput.effort.title'),
            options: resolved.availableEffortLevels,
            value: resolved.effortLevel,
        },
    ] as const;
    const active = controls.find((item) => item.key === picker);
    React.useEffect(() => {
        if (picker !== 'modelMode' || catalog || source.provider !== 'codex' || !online || !current()) return;
        let cancelled = false;
        setLoadingModels(true);
        void machineListCodexModels(machineId, source.cwd)
            .then((result) => {
                if (!cancelled && current() && result.models.length)
                    setCatalog(getCodexRuntimeModelModes(result.models, t));
            })
            .catch(() => {
                /* Keep the built-in list when the runner lacks catalog support. */
            })
            .finally(() => {
                if (!cancelled && current()) setLoadingModels(false);
            });
        return () => {
            cancelled = true;
        };
    }, [picker, catalog, source, online, current, machineId]);
    const scroll = React.useRef<ScrollView>(null);
    React.useEffect(() => {
        mounted.current = true;
        const controller = new AbortController();
        setPreview(null);
        setFailure(null);
        if (online && current()) {
            void apiSocket
                .machineRPC(machineId, 'desktop-session-preview', source, { signal: controller.signal })
                .then((data) => {
                    if (current() && !controller.signal.aborted) setPreview(data);
                })
                .catch(() => {
                    if (current() && !controller.signal.aborted) setFailure('unavailable');
                });
        }
        return () => {
            mounted.current = false;
            controller.abort();
        };
    }, [online, current, machineId, source, reload]);

    const submit = async () => {
        if (!preview || !online || running.current || !current() || !draft.trim() || failure || preview.busy) return;
        running.current = true;
        lock(true);
        setSending(true);
        try {
            const result = await sendDesktopPrompt({
                machineId,
                source,
                preview,
                text: draft,
                modes: {
                    permissionMode: resolved.permissionMode!.key,
                    modelMode: resolved.modelMode!.key,
                    effortLevel: resolved.effortLevel!.key,
                },
                current,
                claim: (params) => apiSocket.machineRPC(machineId, 'desktop-session-claim', params),
                load: async (id) => {
                    let session = await sync.ensureSessionLoaded(id);
                    for (const delay of [250, 700, 1500]) {
                        if (!current()) return null;
                        if (
                            session?.active &&
                            session.metadata?.lifecycleState !== 'archived' &&
                            (source.provider === 'codex'
                                ? session.metadata?.codexThreadId
                                : session.metadata?.claudeSessionId)
                        )
                            break;
                        await new Promise((resolve) => setTimeout(resolve, delay));
                        if (!current()) return null;
                        await sync.refreshSessions();
                        session = storage.getState().sessions[id] ?? null;
                    }
                    return session;
                },
                send: async (id, text, takeoverModes) => {
                    const result = await sync.sendMessage(id, text, { takeoverModes });
                    if (result.sent && current()) {
                        const store = storage.getState();
                        store.updateSessionPermissionMode(id, takeoverModes.permissionMode);
                        store.updateSessionModelMode(id, takeoverModes.modelMode);
                        store.updateSessionEffortLevel(id, takeoverModes.effortLevel);
                    }
                    return result;
                },
            });
            if (!current()) return;
            if ('failure' in result) setFailure(result.failure);
            else {
                sync.onSessionVisible(result.sessionId);
                onOpen(result.sessionId);
            }
        } finally {
            running.current = false;
            if (mounted.current) {
                lock(false);
                setSending(false);
            }
        }
    };
    const problem = !online
        ? t('sessionInfo.resumeSessionMachineOffline')
        : failure
          ? copy[failure]
          : preview?.busy
            ? copy.busy
            : null;
    const disabled = !draft.trim() || !preview || !!problem || sending;
    const hint = (
        <Text style={[styles.note, !!problem && styles.problem]} accessibilityLiveRegion="polite">
            {problem || copy.hint}
        </Text>
    );
    return (
        <>
            <View style={styles.head}>
                <Pressable accessibilityRole="button" disabled={sending} onPress={onBack} style={styles.action}>
                    <Text style={styles.link}>{t('common.back')}</Text>
                </Pressable>
                <Text numberOfLines={1} style={styles.title}>
                    {row.name?.replace(/^\[([^\]]+)\]\(codex:\/\/threads\/[^)]+\)/, '$1')}
                </Text>
                <Pressable accessibilityRole="button" disabled={sending} onPress={refresh} style={styles.action}>
                    <Text style={styles.link}>{copy.refresh}</Text>
                </Pressable>
            </View>
            <ScrollView
                ref={scroll}
                style={styles.scroll}
                keyboardShouldPersistTaps="handled"
                onContentSizeChange={() => scroll.current?.scrollToEnd({ animated: false })}
            >
                {preview?.truncated && <Text style={styles.note}>…</Text>}
                {preview?.messages.map((m, i) => (
                    <View key={i} style={[styles.message, m.role === 'user' && styles.user]}>
                        <MarkdownView markdown={m.text} showOptions={false} />
                    </View>
                ))}
                {preview && !preview.messages.length && (
                    <Text style={styles.note}>{t('components.emptyMessages.noMessages')}</Text>
                )}
                {!preview && !problem && <ActivityIndicator style={styles.action} color={theme.colors.accent} />}
                {compact && hint}
            </ScrollView>
            {!compact && hint}
            <View style={styles.controls}>
                {controls.map((item) => (
                    <Pressable
                        key={item.key}
                        accessibilityRole="button"
                        accessibilityLabel={item.title + ' ' + item.value?.name}
                        disabled={sending}
                        style={styles.chip}
                        onPress={() => openPicker(item.key)}
                    >
                        <Text numberOfLines={1} style={styles.link}>
                            {item.value?.name} ▾
                        </Text>
                    </Pressable>
                ))}
            </View>
            {active && (
                <ChoiceSheet title={active.title} onDismiss={() => openPicker(null)}>
                    <ScrollView keyboardShouldPersistTaps="handled">
                        {active.key === 'modelMode' && loadingModels ? (
                            <ActivityIndicator color={theme.colors.accent} />
                        ) : (
                            active.options.map((option) => (
                                <Pressable
                                    key={option.key}
                                    accessibilityRole="button"
                                    accessibilityState={{ selected: active.value?.key === option.key }}
                                    style={styles.action}
                                    onPress={() => {
                                        select((prev) => ({ ...prev, [active.key]: option.key }));
                                        if (failure === 'modes') setFailure(null);
                                        openPicker(null);
                                    }}
                                >
                                    <Text style={styles.text}>
                                        {active.value?.key === option.key ? '✓ ' : ''}
                                        {option.name}
                                    </Text>
                                </Pressable>
                            ))
                        )}
                    </ScrollView>
                </ChoiceSheet>
            )}
            <View style={styles.compose}>
                <TextInput
                    multiline
                    editable={!sending}
                    placeholderTextColor={theme.colors.textSecondary}
                    placeholder={t('session.inputPlaceholder')}
                    accessibilityLabel={t('session.inputPlaceholder')}
                    style={[styles.input, compact && { maxHeight: 64 }]}
                    value={draft}
                    onChangeText={setDraft}
                />
                <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ disabled }}
                    disabled={disabled}
                    onPress={submit}
                    style={[styles.action, styles.send, disabled && styles.disabled]}
                >
                    {sending ? (
                        <ActivityIndicator color="#291A07" />
                    ) : (
                        <Text style={styles.sendText}>{t('agentInput.send')}</Text>
                    )}
                </Pressable>
            </View>
        </>
    );
}
const styles = StyleSheet.create((theme) => ({
    head: { flexDirection: 'row', alignItems: 'center', paddingHorizontal: 8, gap: 8 },
    action: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 10 },
    link: { color: theme.colors.textSecondary, fontSize: 14 },
    title: { flex: 1, textAlign: 'center', fontSize: 15, color: theme.colors.text, ...Typography.default('semiBold') },
    scroll: { flexGrow: 0, flexShrink: 1, paddingHorizontal: 16 },
    message: { marginVertical: 5, paddingVertical: 8, alignSelf: 'stretch', maxWidth: '95%' },
    user: { paddingHorizontal: 12, borderRadius: 12, backgroundColor: theme.colors.accentSoft, alignSelf: 'flex-end' },
    text: { fontSize: 15, lineHeight: 22, color: theme.colors.text },
    note: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        marginVertical: 9,
        paddingHorizontal: 16,
    },
    problem: { color: theme.colors.textDestructive },
    controls: { flexDirection: 'row', paddingHorizontal: 14, gap: 6 },
    chip: {
        minHeight: 40,
        flexShrink: 1,
        justifyContent: 'center',
        paddingHorizontal: 8,
        borderRadius: 10,
        backgroundColor: theme.colors.accentSoft,
    },
    compose: { flexDirection: 'row', alignItems: 'flex-end', paddingHorizontal: 14, gap: 10 },
    input: {
        flex: 1,
        minHeight: 44,
        maxHeight: 112,
        padding: 10,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        borderRadius: 14,
        color: theme.colors.text,
        fontSize: 15,
    },
    send: { borderRadius: 14, backgroundColor: '#FFBF48', maxWidth: '40%' },
    sendText: { color: '#291A07', fontSize: 14, ...Typography.default('semiBold') },
    disabled: { opacity: 0.48 },
}));
