import React from 'react';
import { ActivityIndicator, Modal as NativeModal, Pressable, Text, View, useWindowDimensions } from 'react-native';
import { Image } from 'expo-image';
import { useUnistyles } from 'react-native-unistyles';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Modal } from '@/modal';
import { t } from '@/text';
import { sync } from '@/sync/sync';
import { loadFilePreviewContent } from '@/utils/filePreviewLoader';

export function ChatImage({ uri, name, ratio = 4 / 3, retry, fill = false }: {
    uri: string; name: string; ratio?: number; retry?: () => void; fill?: boolean;
}) {
    const { theme } = useUnistyles();
    const { width, height } = useWindowDimensions();
    const insets = useSafeAreaInsets();
    const [open, setOpen] = React.useState(false);
    const [failed, setFailed] = React.useState(false);
    const [attempt, setAttempt] = React.useState(0);
    const label = t('common.attachmentAccessibilityLabel', { name });
    return <>
        <Pressable accessibilityRole="button" accessibilityLabel={failed ? t('common.retry') : label}
            onPress={() => {
                if (!failed) return setOpen(true);
                setFailed(false);
                setAttempt(value => value + 1);
                retry?.();
            }}
            style={{ ...(fill ? { flex: 1, alignSelf: 'stretch' as const } : { maxWidth: '100%' as const, width: Math.min(320, width - 72) }),
                borderRadius: 12, overflow: 'hidden',
                backgroundColor: theme.colors.surfaceHigh, minHeight: 44, justifyContent: 'center' }}>
            {failed ? <Text style={{ color: theme.colors.textLink, padding: 12 }}>{name} · {t('common.retry')}</Text> :
                <Image key={attempt} source={{ uri }} contentFit="contain" cachePolicy="memory"
                    onError={() => setFailed(true)} accessibilityLabel={label}
                    style={fill ? { width: '100%', height: '100%' } : { width: '100%', aspectRatio: Math.min(3, Math.max(0.75, ratio)), maxHeight: 350 }} />}
        </Pressable>
        {open && <NativeModal visible transparent animationType="fade" onRequestClose={() => setOpen(false)}>
            <Pressable accessibilityRole="button" accessibilityLabel={t('common.close')} onPress={() => setOpen(false)}
                style={{ flex: 1, backgroundColor: '#090b0ef5', justifyContent: 'center', alignItems: 'center' }}>
                <Image source={{ uri }} contentFit="contain" cachePolicy="memory" style={{ width, height: height * 0.8 }} />
                <Text numberOfLines={1} style={{ color: 'white', padding: 12, maxWidth: '95%' }}>{name}</Text>
                <Text style={{ color: 'white', position: 'absolute', top: insets.top + 8, right: 12, padding: 12 }}>{t('common.close')}</Text>
            </Pressable>
        </NativeModal>}
    </>;
}

type ProjectImageProps = { sessionId: string; path: string };

export function ProjectImage(props: ProjectImageProps) {
    return <ProjectImageContent key={JSON.stringify([props.sessionId, props.path])} {...props} />;
}

function ProjectImageContent({ sessionId, path }: ProjectImageProps) {
    const { theme } = useUnistyles();
    const [uri, setUri] = React.useState<string>();
    const [failed, setFailed] = React.useState(false);
    const [loading, setLoading] = React.useState(false);
    const pending = React.useRef<AbortController | null>(null);
    const name = path.split(/[\\/]/).pop() || path;
    React.useEffect(() => () => pending.current?.abort(), []);
    const read = async () => {
        const generation = sync.getAccountGeneration();
        if (generation === null || pending.current) return;
        const controller = new AbortController();
        pending.current = controller;
        const current = () => !controller.signal.aborted && sync.getAccountGeneration() === generation;
        setLoading(true);
        try {
            const result = await loadFilePreviewContent({
                source: { kind: 'session', id: sessionId }, filePath: path, fileName: name, signal: controller.signal,
                confirmLargeFile: ({ size }) => current() ? Modal.confirm(t('files.largeFileTitle'),
                    t('files.largeFileMessage', { fileName: name, size })) : Promise.resolve(false),
            });
            if (!current()) return;
            setUri(result.imageUri);
            setFailed(!result.imageUri && !result.skippedLargeFile);
        } catch {
            if (current()) setFailed(true);
        } finally {
            pending.current = null;
            if (current()) setLoading(false);
        }
    };
    if (uri) return <ChatImage uri={uri} name={name} retry={() => { setUri(undefined); void read(); }} />;
    return <Pressable accessibilityRole="button" accessibilityLabel={name} onPress={read} disabled={loading}
        style={{ minHeight: 44, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        {loading && <ActivityIndicator color={theme.colors.textLink} />}
        <Text numberOfLines={2} style={{ color: theme.colors.textLink, flexShrink: 1 }}>
            {failed ? t('common.retry') : t('fileBrowser.view')} · {name}
        </Text>
    </Pressable>;
}

export function LinkedImage({ uri }: { uri: string }) {
    const [approvedUri, approve] = React.useState<string>();
    const { theme } = useUnistyles();
    const url = new URL(uri);
    const name = url.host + ' / ' + url.pathname.split('/').pop();
    if (approvedUri === uri) return <ChatImage key={uri} uri={uri} name={name} />;
    return <Pressable accessibilityRole="button" onPress={() => approve(uri)}
        style={{ minHeight: 44, justifyContent: 'center' }}>
        <Text numberOfLines={2} style={{ color: theme.colors.textLink }}>{t('fileBrowser.view')} · {name}</Text>
    </Pressable>;
}
