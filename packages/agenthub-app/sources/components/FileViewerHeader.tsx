import React from 'react';
import { View, Text, Pressable } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { useFileScale } from '@/hooks/useScale';
import { Typography } from '@/constants/Typography';
import { formatFileSize } from '@/utils/filePreviewLoader';
import { t } from '@/text';
import { getSpaceKeyActivationProps } from './keyboardActivation';
import { FileIcon } from './FileIcon';

export function FileViewerHeader({
    fileName,
    path,
    size,
    leading,
    children,
}: {
    fileName: string;
    path: string;
    size?: number | null;
    leading?: React.ReactNode;
    children?: React.ReactNode;
}) {
    const { theme } = useUnistyles();
    const { s } = useFileScale();
    return (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44 }}>
            {leading ?? <FileIcon fileName={fileName} size={s(26)} />}
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                    <Text
                        numberOfLines={1}
                        ellipsizeMode="middle"
                        style={{
                            flex: 1,
                            fontSize: s(15),
                            color: theme.colors.text,
                            ...Typography.default('semiBold'),
                        }}
                    >
                        {fileName}
                    </Text>
                    {size != null && (
                        <Text
                            numberOfLines={1}
                            style={{ fontSize: s(11), color: theme.colors.textSecondary, ...Typography.mono() }}
                        >
                            {formatFileSize(size)}
                        </Text>
                    )}
                </View>
                {path !== fileName && (
                    <Text
                        numberOfLines={1}
                        ellipsizeMode="middle"
                        style={{ fontSize: s(11), color: theme.colors.textSecondary, ...Typography.mono() }}
                    >
                        {path}
                    </Text>
                )}
            </View>
            {children}
        </View>
    );
}

type Mode = 'source' | 'preview';
export function MarkdownModeTabs({ mode, onChange }: { mode: Mode; onChange: (next: Mode) => void }) {
    const { theme } = useUnistyles();
    const { s } = useFileScale();
    return (
        <View accessibilityRole="tablist" style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            {(['source', 'preview'] as const).map((value) => {
                const selected = value === mode;
                const label = value === 'source' ? t('files.source') : t('files.preview');
                const activate = () => onChange(value);
                return (
                    <Pressable
                        key={value}
                        accessibilityRole="tab"
                        accessibilityLabel={label}
                        accessibilityState={{ selected }}
                        aria-selected={selected}
                        onPress={activate}
                        {...getSpaceKeyActivationProps(activate)}
                        style={{ minHeight: 44, minWidth: 44, justifyContent: 'center', flexShrink: 1 }}
                    >
                        {({ pressed }) => (
                            <View
                                style={{
                                    minHeight: 30,
                                    justifyContent: 'center',
                                    borderRadius: 9,
                                    paddingHorizontal: 14,
                                    paddingVertical: 4,
                                    borderWidth: 1,
                                    borderColor: selected ? (theme.dark ? '#FFC461' : '#B7780B') : theme.colors.divider,
                                    backgroundColor: selected ? (theme.dark ? '#392F22' : '#FFF4DE') : 'transparent',
                                    opacity: pressed ? 0.7 : 1,
                                }}
                            >
                                <Text
                                    numberOfLines={1}
                                    style={{
                                        textAlign: 'center',
                                        fontSize: s(13),
                                        includeFontPadding: false,
                                        color: selected
                                            ? theme.dark
                                                ? '#FFD083'
                                                : '#855007'
                                            : theme.colors.textSecondary,
                                        ...Typography.default(selected ? 'semiBold' : 'regular'),
                                    }}
                                >
                                    {label}
                                </Text>
                            </View>
                        )}
                    </Pressable>
                );
            })}
        </View>
    );
}
