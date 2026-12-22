import React from 'react';
import { View, Text, Pressable, TextInput, ScrollView } from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import Octicons from '@expo/vector-icons/Octicons';
import { useUnistyles } from 'react-native-unistyles';
import { t } from '@/text';
import type { Machine } from '@/sync/storageTypes';
import { type NewSessionConfigItem } from '@/utils/newSessionState';
import { type PickerItem } from '@/components/PathPickerContent';
import { getAccessibleActionProps } from '@/components/accessibilityProps';
import { useSettingsScale } from '@/hooks/useScale';
import { getSpaceKeyActivationProps } from '@/components/keyboardActivation';
import { pickerStyles, styles } from '@/app/(app)/new/newSessionStyles';
export type PickerType = 'machine' | 'worktree' | 'credential' | 'agent' | 'model' | 'effort' | 'permission';

type PermissionStyle = { color: string; icon: 'play-forward' | 'pause' };

const MINIMUM_TAP_TARGET = 44;
export const NEW_SESSION_ITEM_ICONS: Record<NewSessionConfigItem['key'], keyof typeof Ionicons.glyphMap> = {
    machine: 'desktop-outline',
    path: 'folder-open-outline',
    agent: 'sparkles-outline',
    permission: 'shield-checkmark-outline',
    credential: 'key-outline',
    worktree: 'git-branch-outline',
};

export function getPermissionStyle(key: string): PermissionStyle | null {
    switch (key) {
        case 'acceptEdits':
        case 'auto_edit':
            return { color: '#A78BFA', icon: 'play-forward' };
        case 'plan':
            return { color: '#5EABA4', icon: 'pause' };
        case 'dontAsk':
        case 'safe-yolo':
            return { color: '#FBBF24', icon: 'play-forward' };
        case 'bypassPermissions':
        case 'yolo':
            return { color: '#F87171', icon: 'play-forward' };
        case 'read-only':
            return { color: '#60A5FA', icon: 'pause' };
        default:
            return null;
    }
}

// All choices share the same keyboard, search and selection behavior.
export function PickerContent({
    title,
    fixedItems,
    items,
    selectedKey,
    onSelect,
    searchPlaceholder,
}: {
    title: string;
    fixedItems?: PickerItem[];
    items: PickerItem[];
    selectedKey: string | null;
    onSelect: (key: string) => void;
    searchPlaceholder?: string;
}) {
    const { theme } = useUnistyles();
    const { s } = useSettingsScale();
    const [search, setSearch] = React.useState('');

    const filtered = React.useMemo(() => {
        if (!search) return items;
        const q = search.toLowerCase();
        return items.filter((item) => item.label.toLowerCase().includes(q));
    }, [search, items]);

    const renderOption = (item: PickerItem) => {
        const isSelected = item.key === selectedKey;
        return (
            <Pressable
                key={item.key}
                accessibilityRole="radio"
                accessibilityLabel={item.label}
                accessibilityState={{ checked: isSelected }}
                aria-checked={isSelected}
                {...getSpaceKeyActivationProps(() => onSelect(item.key))}
                style={(p) => [
                    pickerStyles.option,
                    { gap: s(12), paddingHorizontal: s(12), paddingVertical: s(12), borderRadius: s(12) },
                    p.pressed && pickerStyles.optionPressed,
                    item.dimmed && { opacity: 0.45 },
                ]}
                onPress={() => onSelect(item.key)}
            >
                <Octicons
                    name={isSelected ? 'check-circle-fill' : 'circle'}
                    size={s(16)}
                    color={isSelected ? theme.colors.button.primary.background : theme.colors.textSecondary}
                />
                <View style={{ flex: 1 }}>
                    <Text style={[pickerStyles.optionText, { color: theme.colors.text, fontSize: s(15) }]}>
                        {item.label}
                    </Text>
                    {item.subtitle && (
                        <Text style={[pickerStyles.optionText, { color: theme.colors.textSecondary, fontSize: s(13) }]}>
                            {item.subtitle}
                        </Text>
                    )}
                </View>
            </Pressable>
        );
    };

    return (
        <View style={[pickerStyles.container, { paddingHorizontal: s(16), paddingBottom: s(8) }]}>
            {(!!searchPlaceholder || items.length > 6 || !!search) && (
                <View
                    style={[
                        pickerStyles.searchRow,
                        {
                            backgroundColor: theme.colors.input.background,
                            gap: s(10),
                            paddingHorizontal: s(12),
                            minHeight: MINIMUM_TAP_TARGET,
                            paddingVertical: 0,
                            borderRadius: s(12),
                            marginBottom: s(8),
                        },
                    ]}
                >
                    <Ionicons name="search" size={s(16)} color={theme.colors.textSecondary} />
                    <TextInput
                        value={search}
                        onChangeText={setSearch}
                        placeholder={searchPlaceholder ?? t('newSession.searchFallback')}
                        placeholderTextColor={theme.colors.textSecondary}
                        style={[pickerStyles.searchInput, { color: theme.colors.text, fontSize: s(15) }]}
                        autoCapitalize="none"
                        autoCorrect={false}
                    />
                </View>
            )}

            <ScrollView
                role="radiogroup"
                accessibilityLabel={title}
                style={pickerStyles.optionList}
                keyboardShouldPersistTaps="handled"
            >
                {fixedItems?.map(renderOption)}
                {fixedItems && fixedItems.length > 0 && filtered.length > 0 && (
                    <View
                        style={[
                            pickerStyles.divider,
                            { backgroundColor: theme.colors.divider, marginHorizontal: s(12), marginVertical: s(4) },
                        ]}
                    />
                )}
                {filtered.map(renderOption)}
                {filtered.length === 0 && search.length > 0 && (
                    <Text
                        style={[
                            pickerStyles.emptyText,
                            { color: theme.colors.textSecondary, fontSize: s(14), paddingVertical: s(20) },
                        ]}
                    >
                        {t('sessionHistory.empty')}
                    </Text>
                )}
            </ScrollView>
        </View>
    );
}

// Helper: get machine display name
export function getMachineName(machine: Machine): string {
    return machine.metadata?.displayName || machine.metadata?.host || 'unknown';
}

export function NewSessionSetupCard({
    item,
    onPress,
    children,
    compact,
}: {
    item: NewSessionConfigItem;
    onPress?: () => void;
    children?: React.ReactNode;
    compact?: boolean;
}) {
    const { theme } = useUnistyles();
    const { s } = useSettingsScale();
    const isWarning = item.tone === 'warning';
    const iconColor = isWarning ? theme.colors.status.disconnected : theme.colors.accent;
    const iconName = NEW_SESSION_ITEM_ICONS[item.key];
    const cardBackground = isWarning
        ? `${theme.colors.status.disconnected}12`
        : theme.dark
          ? 'rgba(255, 255, 255, 0.052)'
          : theme.colors.glass.background;
    const cardBorderColor = isWarning
        ? theme.colors.status.disconnected
        : theme.dark
          ? 'rgba(238, 248, 250, 0.14)'
          : theme.colors.glass.border;

    const card = (
        <View style={[styles.setupCardPressable, { borderRadius: s(14) }]}>
            <View
                style={[
                    styles.setupCard,

                    { gap: s(10), borderRadius: s(14), padding: s(12) },
                    { backgroundColor: cardBackground, borderColor: cardBorderColor },
                    compact && [styles.setupCardCompact, { paddingVertical: s(10), paddingHorizontal: s(11) }],
                ]}
            >
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: s(10) }}>
                    <View
                        style={[
                            styles.setupIcon,
                            { backgroundColor: `${iconColor}16`, width: s(34), height: s(34), borderRadius: s(12) },
                        ]}
                    >
                        <Ionicons name={iconName} size={s(18)} color={iconColor} />
                    </View>
                    <View style={styles.setupCardBody}>
                        <View style={[styles.setupCardTitleRow, { gap: s(8) }]}>
                            <Text
                                style={[
                                    styles.setupCardTitle,
                                    { color: theme.colors.text, fontSize: s(14), lineHeight: s(18) },
                                ]}
                            >
                                {item.title}
                            </Text>
                            {onPress && (
                                <Ionicons
                                    name={item.key === 'path' ? 'chevron-forward' : 'chevron-down'}
                                    size={s(16)}
                                    color={theme.colors.textMuted}
                                />
                            )}
                        </View>
                        {!compact && (
                            <Text
                                style={[
                                    styles.setupCardDescription,
                                    {
                                        color: theme.colors.textSecondary,
                                        fontSize: s(12),
                                        lineHeight: s(17),
                                        marginTop: s(3),
                                    },
                                ]}
                                numberOfLines={2}
                            >
                                {item.description}
                            </Text>
                        )}
                        {!children && (
                            <Text
                                style={[
                                    styles.setupCardValue,
                                    { fontSize: s(14), lineHeight: s(19), marginTop: s(8) },
                                    compact && [
                                        styles.setupCardValueCompact,
                                        { marginTop: s(4), fontSize: s(13), lineHeight: s(17) },
                                    ],
                                    { color: isWarning ? theme.colors.status.disconnected : theme.colors.text },
                                ]}
                                numberOfLines={2}
                            >
                                {item.value}
                            </Text>
                        )}
                    </View>
                </View>
                {children}
            </View>
        </View>
    );

    if (!onPress) {
        return card;
    }

    return (
        <Pressable
            {...getAccessibleActionProps(item.title)}
            onPress={onPress}
            style={({ pressed }) => [pressed && styles.configRowPressed]}
        >
            {card}
        </Pressable>
    );
}
