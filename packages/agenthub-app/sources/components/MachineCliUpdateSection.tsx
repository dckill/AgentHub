import { MachineRecoveryButton } from './MachineRecoveryButton';
import React from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import type { CliUpdateStatus } from '@artsum/agenthub-wire';
import { ItemGroup } from './ItemGroup';
import { Typography } from '@/constants/Typography';
import { Modal } from '@/modal';
import { machineCheckCliUpdate, machineUpdateCli } from '@/sync/ops';
import { sync } from '@/sync/sync';
import type { Machine } from '@/sync/storageTypes';
import { getCurrentLanguage, t } from '@/text';
import { cliUpdateLabels } from '@/text/cliUpdateLabels';
import { getMachineCliUpdateView } from '@/utils/cliUpdate';
import { isMachineOnline } from '@/utils/machineUtils';

type Action = 'check' | 'upgrade';
type LocalStatus = { revision: number; status: CliUpdateStatus; pending?: boolean };

export function MachineCliUpdateSection({ machine }: { machine: Machine }) {
    const { theme } = useUnistyles();
    const labels = cliUpdateLabels[getCurrentLanguage()];
    const [action, setAction] = React.useState<Action | null>(null);
    const [reply, setReply] = React.useState<LocalStatus | null>(null);
    const [error, setError] = React.useState('');
    const current = React.useRef<Machine | null>(machine);
    const locked = React.useRef(false);
    React.useLayoutEffect(() => {
        current.current = machine;
        return () => {
            current.current = null;
        };
    }, [machine]);

    // A check can return before the daemon state broadcast. Never pin its result over a newer revision.
    const local = reply?.revision === machine.daemonStateVersion ? reply : null;
    const view = getMachineCliUpdateView(
        local ? { ...machine, daemonState: { ...machine.daemonState, cliUpdate: local.status } } : machine,
    );
    const online = isMachineOnline(machine);
    const missing = view.phase === 'unsupported' && !machine.daemonState?.cliUpdate;
    const pending = !!local?.pending;
    const disabled = !online || view.isBusy || !!action || pending;
    React.useEffect(() => {
        if (!pending) return;
        // Accepted means queued. If the broadcast was missed, allow another check, never replay an upgrade.
        const timer = setTimeout(() => setReply(null), 15000);
        return () => clearTimeout(timer);
    }, [pending]);

    async function run(intent: Action) {
        if (locked.current || disabled || (intent === 'upgrade' && !view.canStartUpdate)) return;
        const generation = sync.getAccountGeneration();
        const isCurrent = () =>
            generation !== null &&
            generation === sync.getAccountGeneration() &&
            current.current?.id === machine.id &&
            isMachineOnline(current.current) &&
            current.current.daemonState?.startedAt === machine.daemonState?.startedAt;
        if (!isCurrent()) return;
        locked.current = true;
        setAction('check');
        setError('');
        let submitting = false;
        try {
            const fresh = await machineCheckCliUpdate(machine.id);
            if (!isCurrent()) return;
            const latest = current.current!;
            if ((latest.daemonState?.cliUpdate?.checkedAt ?? 0) > (fresh.checkedAt ?? 0)) return;
            setReply({ revision: latest.daemonStateVersion, status: fresh });
            const checked = getMachineCliUpdateView({
                ...latest,
                daemonState: { ...latest.daemonState, cliUpdate: fresh },
            });
            if (intent === 'check' || !checked.canStartUpdate || !fresh.latestVersion) return;
            setAction('upgrade');
            const target = fresh.latestVersion;
            const confirmed = await Modal.confirm(
                labels.upgrade + ' CLI',
                fresh.currentVersion + ' → ' + target + '\n\n' + labels.confirm,
                { cancelText: t('common.cancel'), confirmText: labels.upgrade },
            );
            if (!confirmed || !isCurrent()) return;
            const before = current.current!;
            const remote = getMachineCliUpdateView(before);
            if (
                before.daemonStateVersion !== latest.daemonStateVersion &&
                (!remote.canStartUpdate ||
                    remote.latestVersion !== target ||
                    remote.currentVersion !== fresh.currentVersion)
            )
                return;
            submitting = true;
            const result = await machineUpdateCli(machine.id, target);
            if (!isCurrent()) return;
            if (!result.accepted) setError(result.message || result.status.error || labels.failed);
            // Some daemons return the pre-install status until the release has been fetched.
            setReply({ revision: before.daemonStateVersion, status: result.status, pending: result.accepted });
        } catch (e) {
            if (isCurrent())
                setError(e instanceof Error ? e.message : submitting ? labels.failed : t('settings.updateCheckFailed'));
        } finally {
            locked.current = false;
            if (current.current) setAction(null);
        }
    }

    const phase = action === 'check' ? 'checking' : pending && !view.isBusy ? 'updating' : view.phase;
    const target =
        phase === 'updating' || phase === 'restarting'
            ? (view.targetVersion ?? view.latestVersion)
            : view.needsUpdate
              ? view.latestVersion
              : undefined;
    const progress = phase === 'checking' || phase === 'updating' || phase === 'restarting';
    function statusText() {
        if (!online) return t('status.offline');
        if (error) return error;
        if (missing && !action)
            return getCurrentLanguage().startsWith('zh')
                ? '暂时无法读取守护进程状态，请检查更新或恢复设备信息。'
                : 'Daemon state unavailable. Check for updates or recover device information.';
        switch (phase) {
            case 'checking':
                return t('updateBanner.checkingForUpdate');
            case 'updating':
                return labels.upgrading;
            case 'restarting':
                return labels.restarting;
            case 'failed':
                return view.error || (view.targetVersion ? labels.failed : t('settings.updateCheckFailed'));
            case 'up-to-date':
                return t('settings.noUpdatesAvailable');
            case 'unsupported':
                return view.unsupportedReason || t('settings.updateCheckUnavailable');
            default:
                return view.unsupportedReason;
        }
    }
    const status = statusText();
    return (
        <ItemGroup title={t('machine.cliVersion')}>
            <View style={styles.body}>
                <Text style={styles.version}>
                    {view.currentVersion || t('status.unknown')}
                    {target ? ' → ' + target : ''}
                </Text>
                {status && (
                    <View style={styles.line} accessibilityLiveRegion="polite">
                        {online && progress && <ActivityIndicator size="small" color={theme.colors.accent} />}
                        <Text
                            selectable
                            style={[styles.status, online && (error || phase === 'failed') ? styles.error : undefined]}
                        >
                            {status}
                        </Text>
                    </View>
                )}
                {(view.phase !== 'unsupported' || missing) && (
                    <View style={styles.line}>
                        <Pressable
                            accessibilityRole="button"
                            disabled={disabled}
                            accessibilityState={{ disabled }}
                            onPress={() => run('check')}
                            style={({ pressed }) => [styles.button, (pressed || disabled) && styles.dim]}
                        >
                            <Text style={styles.label}>{t('settings.checkForUpdates')}</Text>
                        </Pressable>
                        {online && (machine.metadata === null || (missing && !machine.daemonState)) && !action && (
                            <MachineRecoveryButton id={machine.id} />
                        )}
                        {view.canStartUpdate && !pending && (
                            <Pressable
                                accessibilityRole="button"
                                disabled={disabled}
                                accessibilityState={{ disabled }}
                                onPress={() => run('upgrade')}
                                style={({ pressed }) => [
                                    styles.button,
                                    styles.primary,
                                    (pressed || disabled) && styles.dim,
                                ]}
                            >
                                <Text style={[styles.label, styles.primaryLabel]}>{labels.upgrade}</Text>
                            </Pressable>
                        )}
                    </View>
                )}
            </View>
        </ItemGroup>
    );
}
const styles = StyleSheet.create((theme) => ({
    body: { gap: 12, padding: 16 },
    version: { fontSize: 19, color: theme.colors.text, ...Typography.default('semiBold') },
    line: { flexDirection: 'row', alignItems: 'center', gap: 10, flexWrap: 'wrap' },
    status: { flexShrink: 1, color: theme.colors.textSecondary, fontSize: 14 },
    error: { color: theme.colors.status.error },
    button: {
        minHeight: 44,
        flexGrow: 1,
        flexBasis: 108,
        justifyContent: 'center',
        alignItems: 'center',
        padding: 8,
        borderRadius: 12,
        backgroundColor: theme.colors.surfacePressed,
        borderWidth: 1,
        borderColor: theme.colors.divider,
    },
    label: { fontSize: 15, color: theme.colors.text, textAlign: 'center', ...Typography.default('semiBold') },
    primary: { backgroundColor: theme.colors.accent, borderColor: theme.colors.accent },
    primaryLabel: { color: '#121517' },
    dim: { opacity: 0.55 },
}));
