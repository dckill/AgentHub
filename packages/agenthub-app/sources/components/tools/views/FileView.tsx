import * as React from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { ChatImage } from '@/components/ChatImage';
import Ionicons from '@expo/vector-icons/Ionicons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { z } from 'zod';
import type { ToolViewProps } from './_all';
import { useAttachmentImage } from '@/hooks/useAttachmentImage';
import { t } from '@/text';

const fileInputSchema = z.object({
    ref: z.string(),
    name: z.string(),
    mimeType: z.string().optional(),
    image: z.object({ width: z.number(), height: z.number() }).optional(),
});

export const FileView = React.memo<ToolViewProps>(({ tool, sessionId }) => {
    const { theme } = useUnistyles();
    const parsed = fileInputSchema.safeParse(tool.input);
    const { uri, loading, error, retry } = useAttachmentImage(sessionId ?? '', sessionId && parsed.success ? parsed.data.ref : undefined);
    if (!parsed.success) return null;
    const { name, image } = parsed.data;
    const aspectRatio = image && image.width > 0 && image.height > 0 ? image.width / image.height : 4 / 3;

    return (
        <View style={styles.container} accessibilityLabel={t('common.attachmentAccessibilityLabel', { name })}>
            {uri && <ChatImage key={uri} uri={uri} name={name} ratio={aspectRatio} retry={retry} />}
            {loading && <ActivityIndicator color={theme.colors.textSecondary} />}
            {error && <Pressable accessibilityRole="button" onPress={retry} style={{ minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <Ionicons name="refresh" size={20} color={theme.colors.textLink} />
                <Text style={{ color: theme.colors.textLink }}>{t('common.retry')}</Text>
            </Pressable>}
            <Text style={[styles.name, { color: theme.colors.textSecondary }]} numberOfLines={1}>{name}</Text>
        </View>
    );
});

const styles = StyleSheet.create(() => ({
    container: { gap: 6, paddingBottom: 8 },
    name: { maxWidth: 280, fontSize: 13, fontWeight: '500' },
}));
