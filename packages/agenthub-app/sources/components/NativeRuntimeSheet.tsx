import { runtimeLabel } from '@/text/runtimeLabel';
import * as React from 'react';
import { Pressable, ScrollView, Text, View, useWindowDimensions } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { randomUUID, digestStringAsync, CryptoDigestAlgorithm } from 'expo-crypto';
import { NativeActionSchema, type NativeAction, type NativeRuntime } from '@artsum/agenthub-wire';
import { GlassSurface } from '@/components/glass';
import { Modal } from '@/modal';
import { apiSocket } from '@/sync/apiSocket';
import { canControlRuntime, orderTasks, shiftQueue, QueueIntents, nativeReceiptRejected } from '@/sync/nativeControl';
import { useSessionControlStore } from '@/sync/sessionControlStore';
import { storage, useSession } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { t } from '@/text';

const queueIntents = new QueueIntents();

export function showNativeRuntime(sessionId: string) {
    Modal.show({
        component: RuntimeSheet,
        frame: false,
        props: { sessionId },
        accessibilityLabel: runtimeLabel('title'),
    });
}

function delivery(state: NativeRuntime) {
    const status = state.delivery?.status;
    return status ? runtimeLabel(status === 'steered' ? 'steer' : status) : '';
}

export function RuntimeStrip({ sessionId, state }: { sessionId: string; state?: NativeRuntime }) {
    if (!state || state.phase === 'offline') return null;
    const count = state.tasks.filter((task) => !task.ambient && ['background', 'running'].includes(task.status)).length;
    const label = [
        state.provider === 'claude' ? 'Claude' : 'Codex',
        runtimeLabel(state.phase),
        count ? runtimeLabel('tasks') + ' ' + count : '',
        delivery(state),
    ]
        .filter(Boolean)
        .join(' · ');
    return (
        <Pressable
            accessibilityRole="button"
            accessibilityLabel={runtimeLabel('title') + ' ' + label}
            style={styles.bar}
            onPress={() => showNativeRuntime(sessionId)}
        >
            <Text style={styles.meta} numberOfLines={2}>
                {label}
            </Text>
            <Text style={styles.link}>{runtimeLabel('title')} ›</Text>
        </Pressable>
    );
}

function owner(sessionId: string) {
    const session = storage.getState().sessions[sessionId];
    const control = useSessionControlStore.getState().sessions[sessionId];
    return {
        account: sync.getAccountGeneration(),
        controller: control?.mode === 'controller',
        epoch: control?.controlEpoch,
        active: !!session?.active && session.presence === 'online',
        generation: session?.agentState?.native?.generation,
    };
}

function Tag({ label, status }: { label: string; status?: string }) {
    return (
        <View style={[styles.tag, !!status && styles.status]}>
            {!!status && (
                <View
                    style={[
                        styles.dot,
                        ['running', 'active', 'connected', 'completed', 'ready'].includes(status) && styles.success,
                        ['failed', 'lost', 'offline', 'disconnected', 'error'].includes(status) && styles.failure,
                        ['approval', 'input', 'retry', 'paused'].includes(status) && styles.waiting,
                    ]}
                />
            )}
            <Text selectable style={styles.tagText}>
                {label}
            </Text>
        </View>
    );
}

function Section({ title, count }: { title: string; count?: number }) {
    return (
        <View style={styles.section}>
            <Text accessibilityRole="header" style={styles.heading}>
                {title}
            </Text>
            {count !== undefined && <Text style={styles.count}>{count}</Text>}
            <View style={styles.rule} />
        </View>
    );
}

function Tags({ title, items }: { title: string; items: string[] }) {
    const [expanded, setExpanded] = React.useState(false);
    if (!items.length) return null;
    const limit = 8;
    const toggle = runtimeLabel(expanded ? 'less' : 'more');
    return (
        <>
            <Section title={title} count={items.length} />
            <View style={styles.row}>
                {(expanded ? items : items.slice(0, limit)).map((label) => (
                    <Tag label={label} key={label} />
                ))}
                {items.length > limit && (
                    <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={title + ' · ' + toggle}
                        accessibilityState={{ expanded }}
                        style={styles.action}
                        onPress={() => setExpanded(!expanded)}
                    >
                        <Text style={styles.link}>{toggle}</Text>
                    </Pressable>
                )}
            </View>
        </>
    );
}

function Field({ label, value }: { label: string; value: string }) {
    return (
        <View style={styles.field}>
            <Text style={styles.caption}>{label}</Text>
            <Text selectable style={styles.value}>
                {value}
            </Text>
        </View>
    );
}

function Meter({ label, percent }: { label: string; percent: number }) {
    const now = Math.min(100, Math.max(0, Math.round(percent)));
    return (
        <View
            style={styles.meter}
            accessibilityRole="progressbar"
            accessibilityLabel={label}
            accessibilityValue={{ min: 0, max: 100, now }}
        >
            <View style={[styles.fill, { width: (now + '%') as `${number}%` }]} />
        </View>
    );
}

function RuntimeSheet({ sessionId, onClose }: { sessionId: string; onClose?: () => void }) {
    const session = useSession(sessionId);
    const state = session?.agentState?.native;
    const control = useSessionControlStore((s) => s.sessions[sessionId]);
    const { height, width } = useWindowDimensions();
    const busy = React.useRef(false);
    const mounted = React.useRef(true);
    const [pending, setPending] = React.useState(false);
    React.useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
        };
    }, []);
    const canWrite =
        !!session?.active &&
        session.presence === 'online' &&
        control?.mode === 'controller' &&
        state?.phase !== 'offline';
    const generation = state?.generation;
    const [receipt, setReceipt] = React.useState<string>();
    React.useEffect(() => {
        setReceipt(undefined);
    }, [generation]);
    async function run(build: () => Promise<NativeAction | null>) {
        if (!generation || !canWrite || busy.current) return;
        const before = owner(sessionId);
        if (before.epoch !== control?.controlEpoch || before.generation !== generation) return;
        const valid = () => mounted.current && canControlRuntime(before, owner(sessionId));
        if (!valid()) return;
        busy.current = true;
        setPending(true);
        setReceipt(undefined);
        let queueId: string | undefined;
        try {
            const action = await build();
            if (!action || !valid()) return;
            const parsed = NativeActionSchema.safeParse(action);
            if (!parsed.success) return Modal.alert(runtimeLabel('invalid'));
            if (parsed.data.type === 'queue-add') {
                const digest = await digestStringAsync(
                    CryptoDigestAlgorithm.SHA256,
                    JSON.stringify([
                        before.account,
                        sessionId,
                        session?.metadata?.codexThreadId ?? generation,
                        parsed.data.text,
                    ]),
                );
                if (!valid()) return;
                queueId = queueIntents.reserve(digest, randomUUID);
                parsed.data.messageId = queueId;
            }
            const result = await apiSocket.sessionRPC(sessionId, 'native-action', { generation, action: parsed.data });
            if (!result?.ok) throw new Error('Missing receipt');
            if (queueId) queueIntents.settle(queueId);
            if (valid())
                setReceipt(
                    action.type === 'clear-pending' && result.removedIds
                        ? runtimeLabel('withdrawn') + ' ' + result.removedIds.length + '/' + action.ids.length
                        : runtimeLabel('accepted'),
                );
        } catch (error) {
            const rejected = nativeReceiptRejected(error);
            if (queueId && rejected) queueIntents.settle(queueId);
            if (valid()) setReceipt(runtimeLabel(rejected ? 'rejected' : 'error'));
        } finally {
            busy.current = false;
            if (mounted.current) setPending(false);
        }
    }
    function button(label: string, action: NativeAction, confirm?: string) {
        return controlButton(label, action.type, async () =>
            !confirm ||
            (await Modal.confirm(label, confirm, {
                confirmText: runtimeLabel('confirm'),
                destructive:
                    action.type.startsWith('stop') || action.type === 'queue-remove' || action.type === 'clear-pending',
            }))
                ? action
                : null,
        );
    }
    function prompt(label: string, type: NativeAction['type'], build: (text: string) => NativeAction, value = '') {
        return controlButton(label, type, async () => {
            const text = await Modal.prompt(label, type === 'queue-add' ? runtimeLabel('queueWarning') : '', {
                defaultValue: value,
                confirmText: runtimeLabel('confirm'),
            });
            return text?.trim() ? build(text) : null;
        });
    }
    function controlButton(label: string, type: NativeAction['type'], build: () => Promise<NativeAction | null>) {
        if (!canWrite || !state?.capabilities.includes(type)) return null;
        const destructive = type.startsWith('stop') || type === 'queue-remove' || type === 'clear-pending';
        const disabled =
            pending ||
            (['queue-start', 'review', 'configure', 'reload-skills', 'reload-plugins'].includes(type) &&
                state.phase !== 'idle');
        return (
            <Pressable
                accessibilityRole="button"
                accessibilityLabel={label}
                accessibilityState={{ disabled }}
                disabled={disabled}
                style={({ pressed }) => [styles.action, (disabled || pressed) && styles.muted]}
                onPress={() => void run(build)}
            >
                <Text style={[styles.link, destructive && styles.danger]}>{label}</Text>
            </Pressable>
        );
    }
    const heading = (title: string) => <Section title={title} />;
    const body = (text?: string) =>
        text ? (
            <Text selectable style={styles.body}>
                {text}
            </Text>
        ) : null;
    const config = state?.config ?? {};
    const queue = state?.queue;
    const goal = state?.goal;
    const metadata = session?.metadata;
    const skills = new Set(metadata?.skills);
    const commands = [...new Set(metadata?.slashCommands)].filter((name) => !skills.has(name));
    const windows = session?.agentState?.usageLimits?.windows ?? [];
    const delegation = state?.delegation;
    const sourceTurnId = state?.sourceTurnId;
    return (
        <GlassSurface
            tone="floating"
            style={[styles.surface, { width: Math.min(560, width - 28), height: Math.min(720, height - 42) }]}
        >
            <View style={[styles.bar, styles.toolbar]}>
                <Text accessibilityRole="header" style={styles.title}>
                    {runtimeLabel('title')}
                </Text>
                {button(runtimeLabel('refresh'), { type: 'refresh' })}
                <Pressable accessibilityRole="button" style={styles.action} onPress={onClose}>
                    <Text style={styles.link}>{t('common.close')}</Text>
                </Pressable>
            </View>
            <ScrollView contentContainerStyle={styles.scroll}>
                <View style={styles.card}>
                    <View style={styles.row}>
                        {state && (
                            <Text style={styles.provider}>{state.provider === 'claude' ? 'Claude Code' : 'Codex'}</Text>
                        )}
                        {state && <Tag label={runtimeLabel(state.phase)} status={state.phase} />}
                        {!canWrite && <Tag label={runtimeLabel('readOnly')} />}
                    </View>
                    {(state?.model || metadata?.currentModelCode) && (
                        <Field label={runtimeLabel('model')} value={state?.model ?? metadata?.currentModelCode ?? ''} />
                    )}
                    {state?.requestedModel && <Field label={runtimeLabel('requested')} value={state.requestedModel} />}
                    {state?.confirmedModel && <Field label={runtimeLabel('confirmed')} value={state.confirmedModel} />}
                    {!!state?.retryAt && (
                        <Field label={runtimeLabel('retry')} value={new Date(state.retryAt).toLocaleTimeString()} />
                    )}
                    {!!state?.observedAt && (
                        <Field label={runtimeLabel('observed')} value={new Date(state.observedAt).toLocaleString()} />
                    )}
                </View>
                {body(receipt)}
                {!!state?.pendingIds?.length &&
                    button(
                        runtimeLabel('clearPending'),
                        { type: 'clear-pending', ids: state.pendingIds },
                        runtimeLabel('clearPending') + ' · ' + state.pendingIds.length,
                    )}
                {state && (
                    <>
                        {state.delivery && (
                            <View style={styles.field}>
                                <Tag label={delivery(state)} status={state.delivery.status} />
                                <Text selectable style={styles.caption}>
                                    {state.delivery.id}
                                </Text>
                            </View>
                        )}
                        {state.recentDeliveries
                            ?.filter(
                                (row) =>
                                    row.id !== state.delivery?.id &&
                                    (row.status === 'unconfirmed' || row.status === 'failed'),
                            )
                            .map((row) => (
                                <Text selectable key={row.id} style={styles.body}>
                                    {runtimeLabel(row.status === 'failed' ? 'failed' : 'unconfirmed') + ' · ' + row.id}
                                </Text>
                            ))}
                        {body(state.notice)}
                        {!!state.draft && (
                            <>
                                {heading(runtimeLabel('draft'))}
                                {body(state.draft)}
                            </>
                        )}
                        {!!state.steps?.length && heading(runtimeLabel('plan'))}
                        {state.steps?.map((step, index) => (
                            <View key={index} style={styles.item}>
                                <Tag label={step.status} status={step.status} />
                                {body(step.text)}
                            </View>
                        ))}
                        {goal && (
                            <>
                                {heading(runtimeLabel('goal'))}
                                <View style={styles.field}>
                                    <Tag label={goal.status} status={goal.status} />
                                    {body(
                                        goal.used.toLocaleString() +
                                            ' / ' +
                                            (goal.budget?.toLocaleString() ?? '∞') +
                                            ' tokens',
                                    )}
                                </View>
                                <View style={styles.row}>
                                    {goal.status === 'active' &&
                                        button(runtimeLabel('pause'), { type: 'goal', status: 'paused' })}
                                    {goal.status === 'paused' &&
                                        button(runtimeLabel('resume'), { type: 'goal', status: 'active' })}
                                    {(goal.status === 'active' || goal.status === 'paused') &&
                                        prompt(
                                            runtimeLabel('budget'),
                                            'goal',
                                            (text) => ({
                                                type: 'goal',
                                                status: goal.status === 'active' ? 'active' : 'paused',
                                                tokenBudget: Number(text),
                                            }),
                                            String(goal.budget ?? ''),
                                        )}
                                </View>
                            </>
                        )}
                        {!!state.tasks.length && <Section title={runtimeLabel('tasks')} count={state.tasks.length} />}
                        {orderTasks(state.tasks).map(({ task, depth }) => (
                            <View style={[styles.item, { marginLeft: Math.min(depth, 4) * 12 }]} key={task.id}>
                                <View style={styles.row}>
                                    <Tag label={runtimeLabel(task.status)} status={task.status} />
                                    {task.role && <Tag label={task.role} />}
                                </View>
                                {body(task.title)}
                                {body(task.detail)}
                                <View style={styles.row}>
                                    {task.status === 'running' &&
                                        !!task.toolUseId &&
                                        button(runtimeLabel('move'), {
                                            type: 'background',
                                            id: task.id,
                                            runId: task.runId,
                                        })}
                                    {['running', 'background'].includes(task.status) &&
                                        button(
                                            runtimeLabel('stop'),
                                            { type: 'stop-task', id: task.id, runId: task.runId },
                                            task.title,
                                        )}
                                </View>
                            </View>
                        ))}
                        {!!state.terminals?.length && heading(runtimeLabel('terminals'))}
                        {state.terminals?.map((term) => (
                            <View key={term.id} style={styles.item}>
                                {body(term.id + ' · ' + term.command)}
                                {button(
                                    runtimeLabel('stop'),
                                    { type: 'stop-terminal', id: term.id, itemId: term.itemId },
                                    term.command,
                                )}
                            </View>
                        ))}
                        {queue && (
                            <>
                                {<Section title={runtimeLabel('queue')} count={queue.length} />}
                                {queue.map((entry, index) => (
                                    <View key={entry.id} style={styles.item}>
                                        {body(index + 1 + '. ' + entry.text)}
                                        <View style={styles.row}>
                                            {button(
                                                runtimeLabel('start'),
                                                { type: 'queue-start', id: entry.id },
                                                entry.text,
                                            )}
                                            {entry.editable &&
                                                prompt(
                                                    runtimeLabel('edit'),
                                                    'queue-edit',
                                                    (text) => ({ type: 'queue-edit', id: entry.id, text }),
                                                    entry.text,
                                                )}
                                            {index > 0 &&
                                                button(runtimeLabel('up'), {
                                                    type: 'queue-order',
                                                    ids: shiftQueue(
                                                        queue.map((q) => q.id),
                                                        index,
                                                    ) as [string, ...string[]],
                                                })}
                                            {button(
                                                t('common.delete'),
                                                { type: 'queue-remove', id: entry.id },
                                                entry.text,
                                            )}
                                        </View>
                                    </View>
                                ))}
                                {prompt(runtimeLabel('add'), 'queue-add', (text) => ({
                                    type: 'queue-add',
                                    messageId: randomUUID(),
                                    text,
                                }))}
                            </>
                        )}
                        {canWrite && state.capabilities.includes('review') && (
                            <>
                                {heading(runtimeLabel('review'))}
                                <View style={styles.row}>
                                    {button(
                                        runtimeLabel('changes'),
                                        { type: 'review', target: { type: 'uncommittedChanges' } },
                                        runtimeLabel('review'),
                                    )}
                                    {prompt(runtimeLabel('branch'), 'review', (branch) => ({
                                        type: 'review',
                                        target: { type: 'baseBranch', branch },
                                    }))}
                                    {prompt(runtimeLabel('commit'), 'review', (sha) => ({
                                        type: 'review',
                                        target: { type: 'commit', sha },
                                    }))}
                                    {prompt(runtimeLabel('custom'), 'review', (instructions) => ({
                                        type: 'review',
                                        target: { type: 'custom', instructions },
                                    }))}
                                </View>
                            </>
                        )}
                        {sourceTurnId &&
                            state.phase === 'idle' &&
                            delegation?.status !== 'running' &&
                            delegation?.sourceTurnId !== sourceTurnId &&
                            state.capabilities.includes('preview-review') &&
                            controlButton(runtimeLabel('delegated'), 'delegate', async () => {
                                const original = owner(sessionId);
                                const base = await Modal.prompt(runtimeLabel('baseline'), metadata?.path ?? '');
                                if (!base?.trim() || !mounted.current) return null;
                                const summary = await Modal.prompt(
                                    runtimeLabel('summary'),
                                    runtimeLabel('reviewConsent'),
                                    {
                                        defaultValue: state.report?.summary ?? '',
                                        confirmText: runtimeLabel('delegated'),
                                    },
                                );
                                if (
                                    !summary?.trim() ||
                                    !mounted.current ||
                                    !canControlRuntime(original, owner(sessionId))
                                )
                                    return null;
                                const input = { baseCommit: base.trim(), sourceTurnId, summary: summary.trim() };
                                const { preview } = await apiSocket.sessionRPC(sessionId, 'native-action', {
                                    generation: state.generation,
                                    action: { type: 'preview-review', ...input },
                                });
                                if (!preview || !mounted.current || !canControlRuntime(original, owner(sessionId)))
                                    return null;
                                const approved = await Modal.confirm(
                                    runtimeLabel('delegated'),
                                    [
                                        runtimeLabel('reviewConsent'),
                                        preview.cwd,
                                        preview.baseCommit,
                                        input.summary,
                                        preview.bytes + ' B · SHA-256 ' + preview.digest,
                                        ...preview.files,
                                    ].join('\n'),
                                    { confirmText: runtimeLabel('confirm') },
                                );
                                return approved ? { type: 'delegate', ...input, expectedDigest: preview.digest } : null;
                            })}
                        {delegation && (
                            <>
                                {heading(runtimeLabel('delegated') + ' · ' + runtimeLabel(delegation.status))}
                                {body(delegation.summary)}
                                {body(delegation.baseCommit + ' · ' + delegation.machineId)}
                                {body(delegation.digest)}
                                {delegation.status === 'running' &&
                                    button(
                                        runtimeLabel('stop'),
                                        { type: 'stop-review', id: delegation.taskId },
                                        delegation.summary,
                                    )}
                                {delegation.report &&
                                    body((delegation.report.passed ? '✓ ' : '✕ ') + delegation.report.summary)}
                                {body(delegation.report?.findings.join('\n'))}
                            </>
                        )}
                        {state.report && (
                            <>
                                {heading((state.report.passed ? '✓ ' : '✕ ') + state.report.summary)}
                                {body(state.report.findings.join('\n'))}
                            </>
                        )}
                        {state.capabilities.includes('configure') && (canWrite || Object.keys(config).length > 0) && (
                            <>
                                {heading(runtimeLabel('config'))}
                                {config.agent && <Field label={runtimeLabel('role')} value={config.agent} />}
                                {config.maxTurns != null && (
                                    <Field label={runtimeLabel('turns')} value={String(config.maxTurns)} />
                                )}
                                {config.maxBudgetUsd != null && (
                                    <Field label={runtimeLabel('cost')} value={'$' + config.maxBudgetUsd} />
                                )}
                                {config.report && (
                                    <Tag label={runtimeLabel(config.report === 'tests' ? 'tests' : 'report')} />
                                )}
                                <View style={styles.row}>
                                    {button(runtimeLabel('tests'), {
                                        type: 'configure',
                                        config: { ...config, report: 'tests' },
                                    })}
                                    {button(runtimeLabel('report'), {
                                        type: 'configure',
                                        config: { ...config, report: 'review' },
                                    })}
                                    {state.provider === 'claude' && (
                                        <>
                                            {prompt(runtimeLabel('turns'), 'configure', (text) => ({
                                                type: 'configure',
                                                config: { ...config, maxTurns: Number(text) },
                                            }))}
                                            {prompt(runtimeLabel('cost'), 'configure', (text) => ({
                                                type: 'configure',
                                                config: { ...config, maxBudgetUsd: Number(text) },
                                            }))}
                                        </>
                                    )}
                                    {button(runtimeLabel('reset'), { type: 'configure', config: {} })}
                                </View>
                                {!!state.agents?.length && canWrite && heading(runtimeLabel('role'))}
                                <View style={styles.row}>
                                    {state.agents?.map((agent) => (
                                        <View key={agent} style={styles.wrapper}>
                                            {button(agent, { type: 'configure', config: { ...config, agent } }, agent)}
                                        </View>
                                    ))}
                                </View>
                            </>
                        )}
                        {(state.context ||
                            windows.length > 0 ||
                            (canWrite && state.capabilities.includes('context'))) && (
                            <>
                                {heading(runtimeLabel('context'))}
                                {state.context && (
                                    <View style={styles.card}>
                                        <Field
                                            label={runtimeLabel('tokens')}
                                            value={
                                                state.context.used.toLocaleString() +
                                                ' / ' +
                                                state.context.max.toLocaleString()
                                            }
                                        />
                                        {state.context.max > 0 && (
                                            <Meter
                                                label={runtimeLabel('context')}
                                                percent={(100 * state.context.used) / state.context.max}
                                            />
                                        )}
                                    </View>
                                )}
                                {windows.map((w) => (
                                    <View key={w.id} style={styles.card}>
                                        <Field
                                            label={w.label || w.id}
                                            value={w.utilization == null ? '—' : w.utilization + '%'}
                                        />
                                        {w.utilization != null && (
                                            <Meter label={w.label ?? w.id} percent={w.utilization} />
                                        )}
                                        {!!w.resetsAt && (
                                            <Text style={styles.caption}>
                                                {runtimeLabel('resets') + ' · ' + new Date(w.resetsAt).toLocaleString()}
                                            </Text>
                                        )}
                                    </View>
                                ))}
                                {button(runtimeLabel('context'), { type: 'context' })}
                            </>
                        )}
                        {canWrite &&
                            (state.capabilities.includes('reload-skills') ||
                                state.capabilities.includes('reload-plugins')) && (
                                <>
                                    {heading(runtimeLabel('extensions'))}
                                    <View style={styles.row}>
                                        {button(
                                            runtimeLabel('skills'),
                                            { type: 'reload-skills' },
                                            runtimeLabel('skills'),
                                        )}
                                        {button(
                                            runtimeLabel('plugins'),
                                            { type: 'reload-plugins' },
                                            runtimeLabel('plugins'),
                                        )}
                                    </View>
                                </>
                            )}
                        {!!metadata?.mcpServers?.length && (
                            <View style={styles.group}>
                                <Section title={runtimeLabel('servers')} count={metadata.mcpServers.length} />
                                {metadata.mcpServers.map(({ name, status }, index) => (
                                    <View key={index} style={styles.field}>
                                        <Text selectable style={styles.body}>
                                            {name}
                                        </Text>
                                        <Tag label={status} status={status} />
                                    </View>
                                ))}
                            </View>
                        )}
                        <Tags title={runtimeLabel('skillList')} items={[...skills]} />
                        <Tags title={runtimeLabel('commands')} items={commands} />
                    </>
                )}
            </ScrollView>
        </GlassSurface>
    );
}

const styles = StyleSheet.create((theme) => ({
    surface: { borderRadius: 22, paddingHorizontal: 16, overflow: 'hidden' },
    toolbar: { paddingVertical: 8 },
    scroll: { paddingBottom: 28, gap: 6 },
    bar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', minHeight: 44, gap: 8 },
    meta: { flex: 1, color: theme.colors.textSecondary, fontSize: 13 },
    title: { flex: 1, color: theme.colors.text, fontSize: 18, fontWeight: '700' },
    section: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 12, marginBottom: 4 },
    heading: { color: theme.colors.text, fontSize: 15, flexShrink: 1, fontWeight: '600' },
    rule: { flex: 1, height: 1, backgroundColor: theme.colors.divider },
    count: { color: theme.colors.textSecondary, fontSize: 12, fontWeight: '600' },
    card: { padding: 12, borderRadius: 14, backgroundColor: theme.colors.surface, gap: 8 },
    provider: { fontWeight: '700', fontSize: 17, color: theme.colors.text, marginRight: 4 },
    field: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 6 },
    caption: { color: theme.colors.textSecondary, fontSize: 13, maxWidth: '100%' },
    value: { color: theme.colors.text, fontSize: 14, fontWeight: '500', maxWidth: '100%' },
    group: { gap: 8 },
    tag: {
        flexDirection: 'row',
        alignItems: 'center',
        borderRadius: 8,
        paddingHorizontal: 9,
        paddingVertical: 6,
        backgroundColor: theme.colors.surfaceHigh,
        maxWidth: '100%',
        gap: 6,
    },
    tagText: { flexShrink: 1, fontSize: 13, color: theme.colors.text },
    status: { alignSelf: 'flex-start', backgroundColor: theme.colors.surfaceSelected, borderRadius: 18 },
    dot: { height: 7, width: 7, borderRadius: 4, backgroundColor: theme.colors.textSecondary },
    success: { backgroundColor: theme.colors.success },
    failure: { backgroundColor: theme.colors.textDestructive },
    waiting: { backgroundColor: theme.colors.warning },
    meter: { height: 6, borderRadius: 3, overflow: 'hidden', backgroundColor: theme.colors.divider },
    fill: { height: 6, backgroundColor: theme.colors.textLink, borderRadius: 3 },
    item: { backgroundColor: theme.colors.surface, borderRadius: 12, padding: 10, gap: 6 },
    row: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6 },
    body: { color: theme.colors.text, fontSize: 14, lineHeight: 21, maxWidth: '100%' },
    wrapper: { maxWidth: '100%' },
    action: {
        minHeight: 44,
        maxWidth: '100%',
        justifyContent: 'center',
        paddingHorizontal: 10,
        alignSelf: 'flex-start',
        backgroundColor: theme.colors.surface,
        borderColor: theme.colors.divider,
        borderWidth: 1,
        borderRadius: 11,
    },
    danger: { color: theme.colors.textDestructive },
    link: { fontSize: 14, fontWeight: '600', color: theme.colors.textLink },
    muted: { opacity: 0.45 },
}));
