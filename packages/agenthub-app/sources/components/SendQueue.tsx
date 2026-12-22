import React from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { sync } from '@/sync/sync';
import { t } from '@/text';
import { Modal } from '@/modal';

export function SendQueue({ sessionId }: { sessionId: string }) {
    const { theme } = useUnistyles();
    React.useSyncExternalStore(sync.subscribeOutbox, sync.outboxVersion, sync.outboxVersion);
    const { ids, state } = sync.outboxStatus(sessionId);
    const [expanded, setExpanded] = React.useState(false);
    if (!ids.length) return null;
    const label = state === 'blocked' ? t('status.blockedSend') : state === 'retry' ? t('status.retrySend') : t('status.queuedSend');
    const busy = state === 'sending';
    return <View style={{ marginHorizontal: 12, backgroundColor: theme.colors.surfaceHigh, borderRadius: 12, paddingHorizontal: 12 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <Pressable accessibilityRole="button" accessibilityState={{ expanded }} onPress={() => setExpanded(value => !value)}
                style={{ flex: 1, minHeight: 44, justifyContent: 'center' }}>
                <Text style={{ color: theme.colors.text }}>{label} · {ids.length} {expanded ? '⌃' : '⌄'}</Text>
            </Pressable>
            {!busy && <Pressable accessibilityRole="button" onPress={() => sync.retrySend(sessionId)}
                style={{ minHeight: 44, justifyContent: 'center' }}><Text style={{ color: theme.colors.textLink }}>{t('common.retry')}</Text></Pressable>}
        </View>
        {expanded && <ScrollView style={{ maxHeight: 160 }} nestedScrollEnabled>{ids.map((id, index) => (
            <View key={id} style={{ flexDirection: 'row', alignItems: 'center', minHeight: 44 }}>
                <Text style={{ flex: 1, color: theme.colors.textSecondary }}>{t('status.queuedSend')} {index + 1} · {id.slice(-6)}</Text>
                {!busy && <Pressable accessibilityRole="button" style={{ minHeight: 44, justifyContent: 'center' }} onPress={async () => {
                    const generation = sync.getAccountGeneration();
                    if (await Modal.confirm(t('common.discard'), t('status.discardSend')) && generation !== null && generation === sync.getAccountGeneration()) {
                        sync.discardSend(sessionId, id);
                    }
                }}><Text style={{ color: theme.colors.textLink }}>{t('common.discard')}</Text></Pressable>}
            </View>
        ))}</ScrollView>}
    </View>;
}
