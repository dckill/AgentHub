import * as React from 'react';
import { View, Pressable, Text } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import Ionicons from '@expo/vector-icons/Ionicons';
import { AmberRaisedFill, amberFrameStyle } from './AmberRaisedFill';
import { t } from '@/text';
import { SessionChrome } from './SessionChrome';
import { Typography } from '@/constants/Typography';
import { layout } from '@/components/layout';
import { getAmberRaisedButtonVisuals } from './amberVisuals';
import { getAccessibleTabProps } from './accessibilityProps';

export type TabType = 'machines' | 'sessions' | 'settings';

interface TabBarProps {
    activeTab: TabType;
    onTabPress: (tab: TabType) => void;
}

const styles = StyleSheet.create((theme) => ({
    outerContainer: {
        backgroundColor: theme.colors.surface,
        borderTopWidth: 1,
        borderTopColor: theme.colors.divider,
    },
    innerContainer: {
        flexDirection: 'row',
        justifyContent: 'space-around',
        alignItems: 'flex-start',
        maxWidth: layout.maxWidth,
        width: '100%',
        alignSelf: 'center',
    },
    tab: {
        flex: 1,
        alignItems: 'center',
        paddingTop: 7,
        paddingBottom: 5,
    },
    tabContent: {
        alignItems: 'center',
        position: 'relative',
    },
    iconFrame: {
        width: 48,
        height: 32,
        borderRadius: 14,
        alignItems: 'center',
        justifyContent: 'center',
        borderWidth: 1,
        overflow: 'hidden',
    },
    label: {
        fontSize: 10,
        marginTop: 3,
        ...Typography.default(),
    },
    labelActive: {
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    labelInactive: {
        color: theme.colors.textSecondary,
    },
}));

function TabIcon(props: { type: TabType; active: boolean }) {
    const { theme } = useUnistyles();
    const amberVisuals = getAmberRaisedButtonVisuals(theme);
    const color = props.active ? theme.colors.button.primary.tint : theme.colors.textSecondary;
    const frameStyle = [
        styles.iconFrame,
        props.active
            ? amberFrameStyle(theme, amberVisuals)
            : { backgroundColor: 'transparent', borderColor: 'transparent' },
    ];
    const activeFill = props.active ? <AmberRaisedFill visuals={amberVisuals} /> : null;

    if (props.type === 'machines') {
        return (
            <View style={frameStyle}>
                {activeFill}
                <Ionicons name="desktop-outline" size={22} color={color} />
            </View>
        );
    }

    if (props.type === 'sessions') {
        return (
            <View style={frameStyle}>
                {activeFill}
                <Ionicons name="chatbubbles-outline" size={22} color={color} />
            </View>
        );
    }

    return (
        <View style={frameStyle}>
            {activeFill}
            <Ionicons name="settings-outline" size={23} color={color} />
        </View>
    );
}

export const TabBar = React.memo(({ activeTab, onTabPress }: TabBarProps) => {
    const insets = useSafeAreaInsets();

    const tabs: { key: TabType; label: string }[] = React.useMemo(() => {
        return [
            { key: 'machines', label: t('tabs.machines') },
            { key: 'sessions', label: t('tabs.sessions') },
            { key: 'settings', label: t('tabs.settings') },
        ];
    }, []);

    return (
        <View style={[styles.outerContainer, { paddingBottom: insets.bottom }]}>
            <SessionChrome edge="bottom" />
            <View accessibilityRole="tablist" style={styles.innerContainer}>
                {tabs.map((tab) => {
                    const isActive = activeTab === tab.key;

                    return (
                        <Pressable
                            key={tab.key}
                            {...getAccessibleTabProps(tab.label, isActive)}
                            style={styles.tab}
                            onPress={() => onTabPress(tab.key)}
                            hitSlop={8}
                        >
                            <View style={styles.tabContent}>
                                <TabIcon type={tab.key} active={isActive} />
                            </View>
                            <Text style={[styles.label, isActive ? styles.labelActive : styles.labelInactive]}>
                                {tab.label}
                            </Text>
                        </Pressable>
                    );
                })}
            </View>
        </View>
    );
});
