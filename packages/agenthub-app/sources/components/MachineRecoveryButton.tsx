import React from 'react';
import { Pressable, Text } from 'react-native';
import type { MachineRecoveryPreview } from '@artsum/agenthub-wire';
import { Modal } from '@/modal';
import { httpClient } from '@/sync/authenticatedHttpClient';
import { verifyMachineRecovery } from '@/sync/machineRecovery';
import { sync } from '@/sync/sync';
import { getCurrentLanguage, t } from '@/text';
import { useUnistyles } from 'react-native-unistyles';

export function MachineRecoveryButton({ id }: { id: string }) {
    const { theme } = useUnistyles();
    const [busy, setBusy] = React.useState(false);
    const locked = React.useRef(false);
    const zh = getCurrentLanguage().startsWith('zh');
    const title = zh ? '恢复设备信息' : 'Recover device information';
    const retry = zh
        ? '设备信息已变化或验证失败，请刷新后重试。'
        : 'Device data changed or verification failed. Refresh and try again.';
    async function recover() {
        const credentials = sync.getCredentials();
        const generation = sync.getAccountGeneration();
        if (locked.current || !credentials || generation === null) return;
        const current = () => generation === sync.getAccountGeneration();
        const path = '/v1/machines/' + encodeURIComponent(id) + '/recovery';
        locked.current = true;
        setBusy(true);
        try {
            await sync.refreshMachines();
            if (!current()) return;
            const { data } = await httpClient.request<{ preview: MachineRecoveryPreview | null }>(credentials, path);
            if (!current()) return;
            if (!data.preview) {
                Modal.alert(
                    title,
                    zh
                        ? '请在异常设备上等任务结束后运行 agenthub daemon repair --restart。设备上线约 1 分钟后重试，请在 15 分钟内完成。无需删除设备或退出登录。'
                        : 'Restart the AgentHub daemon on this computer, then retry within 15 minutes. Keep the device and login.',
                );
                return;
            }
            const verified = await verifyMachineRecovery(data.preview, sync.encryption);
            if (!current()) return;
            if (!verified) return Modal.alert(title, retry);
            const note = verified.commit.keepMetadata
                ? zh
                    ? '保留现有名称和分组。'
                    : 'Keep the name and group.'
                : zh
                  ? '将使用主机名替换旧设备信息，保留设备 ID 和分组。'
                  : 'Replace old device information with the registered host. Keep the device ID and group.';
            const confirmed = await Modal.confirm(title, verified.host + ' · CLI ' + verified.version + '\n' + note, {
                cancelText: t('common.cancel'),
                confirmText: title,
            });
            if (!confirmed || !current()) return;
            await httpClient.request(credentials, path, { method: 'POST', body: verified.commit });
            if (current()) await sync.refreshMachines();
        } catch {
            if (current()) Modal.alert(title, retry);
        } finally {
            locked.current = false;
            setBusy(false);
        }
    }
    return (
        <Pressable
            accessibilityRole="button"
            disabled={busy}
            onPress={recover}
            style={{ minHeight: 44, justifyContent: 'center' }}
        >
            <Text style={{ color: theme.colors.accent }}>{busy ? '…' : title}</Text>
        </Pressable>
    );
}
