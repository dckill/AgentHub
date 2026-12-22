import { QueueIntents } from '@/sync/nativeControl';
import { runtimeLabel } from '@/text/runtimeLabel';
import * as React from 'react';
import { useWindowDimensions, ActivityIndicator, Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { randomUUID } from 'expo-crypto';
import * as Clipboard from 'expo-clipboard';
import { useRouter } from 'expo-router';
import { GlassSurface } from '@/components/glass';
import { Modal } from '@/modal';
import { t } from '@/text';
import { useSession } from '@/sync/storage';
import { claudeListRewindPoints, codexListRewindPoints, forkAndSpawn } from '@/sync/ops';
import { runSessionActionRequest } from '@/sync/sessionActionRequestLifecycle';
import { sync } from '@/sync/sync';
import { getSessionForkSource, selectForkPoint } from '@/utils/sessionFork';

const copyIntents = new QueueIntents();

export type DuplicateSheetProps = {
    sessionId: string;
    initialRewindPointId?: string;
    initialMessageText?: string;
    initialForkedFromMessageId?: string;
    onClose?: () => void;
};

type RewindPoint = { id: string; text: string; timestamp: number };

export function showDuplicateSheet(props: Omit<DuplicateSheetProps, 'onClose'>): void {
    Modal.show({
        component: DuplicateSheet,
        frame: false,
        props,
        accessibilityLabel: t('session.duplicateSheetTitle'),
    });
}

export const DuplicateSheet = React.memo(function DuplicateSheet({
    sessionId,
    initialRewindPointId,
    initialMessageText,
    initialForkedFromMessageId,
    onClose,
}: DuplicateSheetProps) {
    const session = useSession(sessionId);
    const router = useRouter();
    const { theme } = useUnistyles();
    const { height, width } = useWindowDimensions();
    const source = session ? getSessionForkSource(session) : null;
    const machineId = source?.machineId;
    const directory = source?.directory;
    const kind = source?.kind;
    const nativeId = source?.kind === 'codex' ? source.codexThreadId : source?.claudeSessionId;
    const [wholeTurn, setWholeTurn] = React.useState(false);
    const [canChoose, setCanChoose] = React.useState(false);
    const busy = React.useRef(false);
    const mounted = React.useRef(false);
    React.useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    const [points, setPoints] = React.useState<RewindPoint[] | null>(null);
    const [error, setError] = React.useState<string | null>(null);
    const [selectedId, setSelectedId] = React.useState(initialRewindPointId ?? null);
    const [loadVersion, setLoadVersion] = React.useState(0);
    const [copied, setCopied] = React.useState(false);
    const [submitting, setSubmitting] = React.useState(false);

    React.useEffect(() => {
        let cancelled = false;
        const generation = sync.getAccountGeneration();
        const isCurrent = () => !cancelled && generation !== null && sync.getAccountGeneration() === generation;
        setPoints(null);
        setCanChoose(false);
        setWholeTurn(false);
        setError(null);
        void (async () => {
            if (!machineId || !directory || !nativeId) {
                if (isCurrent()) {
                    setPoints([]);
                    setError(t('session.forkErrorMissingMetadata'));
                }
                return;
            }
            const result =
                kind === 'codex'
                    ? await codexListRewindPoints({
                          machineId,
                          directory,
                          codexThreadId: nativeId,
                      })
                    : await claudeListRewindPoints({
                          machineId,
                          directory,
                          claudeSessionId: nativeId,
                      });
            if (!isCurrent()) return;
            if (result.type === 'success') {
                setCanChoose('supportsCompleteTurn' in result && !!result.supportsCompleteTurn);
                const normalized = result.points
                    .map((point) => ({
                        id: 'itemId' in point ? point.itemId : point.uuid,
                        text: point.text,
                        timestamp: point.timestamp,
                    }))
                    .reverse();
                setSelectedId(selectForkPoint(normalized, initialRewindPointId, initialMessageText));
                setPoints(normalized);
                setError(null);
            } else {
                setPoints([]);
                setError(result.errorMessage);
            }
        })().catch((reason) => {
            if (isCurrent()) {
                setPoints([]);
                setError(reason instanceof Error ? reason.message : t('session.forkErrorGeneric'));
            }
        });
        return () => {
            cancelled = true;
        };
    }, [loadVersion, sessionId, kind, machineId, directory, nativeId, initialRewindPointId, initialMessageText]);

    const selected = points?.find((point) => point.id === selectedId) ?? null;
    const submit = React.useCallback(() => {
        if (!source || !selected || busy.current) return;
        busy.current = true;
        const generation = sync.getAccountGeneration();
        const isCurrent = () => mounted.current && generation !== null && sync.getAccountGeneration() === generation;
        setSubmitting(true);
        void (async () => {
            const preservesInitialLineage =
                selected.id === selectForkPoint(points ?? [], initialRewindPointId, initialMessageText);
            const operationId =
                source.kind === 'codex'
                    ? copyIntents.reserve(
                          JSON.stringify([
                              generation,
                              sessionId,
                              source.machineId,
                              source.directory,
                              source.codexThreadId,
                              selected.id,
                              canChoose && wholeTurn,
                          ]),
                          randomUUID,
                      )
                    : undefined;
            const result = await runSessionActionRequest({
                isCurrent,
                request: async () =>
                    source.kind === 'codex'
                        ? await forkAndSpawn(source, {
                              cutAfterItemId: selected.id,
                              includeAnswer: canChoose && wholeTurn,
                              operationId,
                              forkedFromMessageId: preservesInitialLineage ? initialForkedFromMessageId : undefined,
                          })
                        : await forkAndSpawn(source, {
                              cutAfterUuid: selected.id,
                              forkedFromMessageId: preservesInitialLineage ? initialForkedFromMessageId : undefined,
                          }),
            });
            if (result === null) return;
            if (result.type === 'success') {
                if (operationId) copyIntents.settle(operationId);
                if (!isCurrent()) return;
                onClose?.();
                router.push(`/session/${result.sessionId}`);
                return;
            }
            const message = result.type === 'error' ? result.errorMessage : t('session.forkErrorGeneric');
            Modal.alert(t('common.error'), message);
        })()
            .catch((reason) => {
                if (!isCurrent()) return;
                Modal.alert(
                    t('common.error'),
                    reason instanceof Error ? reason.message : t('session.forkErrorGeneric'),
                );
            })
            .finally(() => {
                busy.current = false;
                if (mounted.current) setSubmitting(false);
            });
    }, [
        initialForkedFromMessageId,
        initialMessageText,
        initialRewindPointId,
        onClose,
        router,
        selected,
        source,
        points,
        canChoose,
        wholeTurn,
    ]);

    return (
        <GlassSurface
            tone="floating"
            style={[
                styles.container,
                {
                    width: Math.min(520, width - 32),
                    height: Math.min(500, height - 48),
                },
            ]}
        >
            <View style={styles.header}>
                <View style={styles.headingRow}>
                    <Text accessibilityRole="header" style={styles.title}>
                        {t('session.duplicateSheetTitle')}
                    </Text>
                    {!!initialMessageText && (
                        <Pressable
                            accessibilityRole="button"
                            style={styles.copy}
                            onPress={async () => {
                                try {
                                    const ok = await Clipboard.setStringAsync(initialMessageText);
                                    if (mounted.current) setCopied(ok);
                                } catch {
                                    if (mounted.current) Modal.alert(t('common.error'), t('common.retry'));
                                }
                            }}
                        >
                            <Text style={styles.copyText}>{copied ? t('common.copied') : t('common.copy')}</Text>
                        </Pressable>
                    )}
                </View>
                {height >= 440 && <Text style={styles.subtitle}>{t('session.duplicateSheetSubtitle')}</Text>}
            </View>
            <ScrollView
                keyboardShouldPersistTaps="handled"
                style={styles.list}
                contentContainerStyle={styles.listContent}
            >
                {points === null ? (
                    <View accessibilityLabel={t('common.loading')} style={styles.state}>
                        <ActivityIndicator color={theme.colors.textSecondary} />
                    </View>
                ) : error ? (
                    <View style={styles.state}>
                        <Text style={styles.stateText}>{error}</Text>
                        <Pressable
                            accessibilityRole="button"
                            onPress={() => setLoadVersion((value) => value + 1)}
                            style={styles.retryButton}
                        >
                            <Text style={styles.retryText}>{t('common.retry')}</Text>
                        </Pressable>
                    </View>
                ) : points.length === 0 ? (
                    <View style={styles.state}>
                        <Text style={styles.stateText}>{t('session.duplicateSheetEmpty')}</Text>
                    </View>
                ) : (
                    points.map((point) => {
                        const selected = point.id === selectedId;
                        return (
                            <Pressable
                                key={point.id}
                                accessibilityRole="radio"
                                accessibilityState={{ checked: selected }}
                                aria-checked={selected}
                                disabled={submitting}
                                onPress={() => setSelectedId(point.id)}
                                style={({ pressed }) => [
                                    styles.row,
                                    selected && styles.rowSelected,
                                    pressed && styles.rowPressed,
                                ]}
                            >
                                <Text numberOfLines={3} style={styles.rowText}>
                                    {compactPreview(point.text)}
                                </Text>
                                <Text style={styles.rowMeta}>
                                    {selected ? '✓  ' : ''}
                                    {new Date(point.timestamp).toLocaleString()}
                                </Text>
                            </Pressable>
                        );
                    })
                )}
            </ScrollView>
            {kind === 'codex' && canChoose ? (
                <Pressable
                    accessibilityRole="checkbox"
                    accessibilityState={{ checked: wholeTurn, disabled: submitting }}
                    disabled={submitting}
                    onPress={() => setWholeTurn((value) => !value)}
                    style={styles.row}
                >
                    <Text style={styles.rowText}>
                        {wholeTurn ? '☑ ' : '☐ '}
                        {runtimeLabel('entireTurn')}
                    </Text>
                    {!wholeTurn && <Text style={styles.rowMeta}>{runtimeLabel('promptOnly')}</Text>}
                </Pressable>
            ) : (
                <Text style={styles.rowMeta}>
                    {kind === 'claude' ? runtimeLabel('entireTurn') : runtimeLabel('promptOnly')}
                </Text>
            )}
            <View style={styles.actions}>
                <Pressable
                    accessibilityRole="button"
                    disabled={submitting}
                    onPress={onClose}
                    style={({ pressed }) => [styles.button, styles.secondaryButton, pressed && styles.pressed]}
                >
                    <Text style={styles.secondaryText}>{t('common.cancel')}</Text>
                </Pressable>
                <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ disabled: !selected || submitting }}
                    disabled={!selected || submitting}
                    onPress={submit}
                    style={({ pressed }) => [
                        styles.button,
                        styles.primaryButton,
                        (!selected || submitting) && styles.disabled,
                        pressed && styles.pressed,
                    ]}
                >
                    {submitting ? (
                        <ActivityIndicator color={theme.colors.button.primary.tint} />
                    ) : (
                        <Text style={styles.primaryText}>{t('session.duplicateSheetConfirm')}</Text>
                    )}
                </Pressable>
            </View>
        </GlassSurface>
    );
});

function normalizeText(text: string): string {
    return text.trim().replace(/\s+/g, ' ');
}

function compactPreview(text: string): string {
    const compact = normalizeText(text);
    return compact.length > 160 ? `${compact.slice(0, 160)}…` : compact;
}

const styles = StyleSheet.create((theme) => ({
    container: { borderRadius: 18, overflow: 'hidden', backgroundColor: theme.colors.canvas },
    header: {
        paddingHorizontal: 20,
        paddingTop: 18,
        paddingBottom: 14,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    headingRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
    copy: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 4 },
    copyText: { color: theme.colors.textLink, fontSize: 14, fontWeight: '600' },
    title: { flex: 1, color: theme.colors.text, fontSize: 18, fontWeight: '700' },
    subtitle: { color: theme.colors.textSecondary, fontSize: 13, lineHeight: 18, marginTop: 5 },
    list: { flex: 1, minHeight: 0 },
    listContent: { paddingVertical: 6 },
    state: { minHeight: 180, padding: 24, alignItems: 'center', justifyContent: 'center', gap: 14 },
    stateText: { color: theme.colors.textSecondary, fontSize: 14, lineHeight: 20, textAlign: 'center' },
    retryButton: {
        minHeight: 40,
        paddingHorizontal: 16,
        justifyContent: 'center',
        borderRadius: 10,
        backgroundColor: theme.colors.surfaceHigh,
    },
    retryText: { color: theme.colors.text, fontSize: 14, fontWeight: '600' },
    row: {
        borderLeftWidth: 3,
        borderLeftColor: 'transparent',
        paddingHorizontal: 17,
        paddingVertical: 12,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    rowSelected: { backgroundColor: theme.colors.accentSoft, borderLeftColor: theme.colors.button.primary.background },
    rowPressed: { opacity: 0.76 },
    rowText: { color: theme.colors.text, fontSize: 14, lineHeight: 20 },
    rowMeta: { color: theme.colors.textSecondary, fontSize: 12, marginTop: 5 },
    actions: {
        flexDirection: 'row',
        gap: 10,
        padding: 16,
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.colors.divider,
    },
    button: { flex: 1, minHeight: 44, borderRadius: 11, alignItems: 'center', justifyContent: 'center' },
    primaryButton: { backgroundColor: theme.colors.button.primary.background },
    secondaryButton: { backgroundColor: theme.colors.surfaceHigh },
    primaryText: { textAlign: 'center', color: theme.colors.button.primary.tint, fontSize: 15, fontWeight: '700' },
    secondaryText: { textAlign: 'center', color: theme.colors.text, fontSize: 15, fontWeight: '600' },
    disabled: { opacity: 0.42 },
    pressed: { opacity: 0.72 },
}));
