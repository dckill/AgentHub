import { getComposerOverlayVisuals } from './composerVisuals';
import * as React from 'react';
import { Pressable, ScrollView, View, Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { hapticsLight } from './haptics';
import { AgentInputRadioOption } from './AgentInputRadioOption';
import { ChoiceSheet } from './ChoiceSheet';
import type { EffortLevel, ModelMode, PermissionMode } from './modelModeOptions';

interface AgentInputSettingsOverlayProps {
    isCodex: boolean;
    isWide: boolean;
    availableModes: PermissionMode[];
    permissionModeKey: string;
    availableModels: ModelMode[];
    modelModeKey?: string;
    availableEffortLevels: EffortLevel[];
    effortLevelKey?: string;
    onDismiss: () => void;
    onPermissionModeChange?: (mode: PermissionMode) => void;
    onModelModeChange?: (mode: ModelMode) => void;
    onEffortLevelChange?: (level: EffortLevel) => void;
    withSandboxSuffix: (label: string, modeKey?: string) => string;
}

type Group = 'permission' | 'model' | 'effort';

export const AgentInputSettingsOverlay = React.memo((props: AgentInputSettingsOverlayProps) => {
    const [group, setGroup] = React.useState<Group>('permission');
    const hasEffort = props.availableEffortLevels.length > 0 && !!props.onEffortLevelChange;
    const active = group === 'effort' && !hasEffort ? 'model' : group;
    const permissionTitle = props.isCodex
        ? t('agentInput.codexPermissionMode.title')
        : t('agentInput.permissionMode.title');
    const tab = (key: Group, title: string, value?: string) => (
        <Pressable
            accessibilityRole="tab"
            accessibilityState={{ selected: active === key }}
            accessibilityLabel={value ? title + ', ' + value : title}
            onPress={() => setGroup(key)}
            style={[styles.tab, active === key && styles.active]}
        >
            <Text style={styles.title} numberOfLines={2}>
                {title}
            </Text>
            {value && (
                <Text style={[styles.value, active === key && styles.activeValue]} numberOfLines={1}>
                    {value}
                </Text>
            )}
        </Pressable>
    );
    return (
        <ChoiceSheet title={t('settings.title')} onDismiss={props.onDismiss} stableHeight>
            <View accessibilityRole="tablist" style={styles.tabs}>
                {tab(
                    'permission',
                    t('agentInput.permissionMode.title'),
                    props.availableModes.find((mode) => mode.key === props.permissionModeKey)?.name,
                )}
                {tab(
                    'model',
                    t('agentInput.model.title'),
                    props.availableModels.find((model) => model.key === props.modelModeKey)?.name,
                )}
                {hasEffort &&
                    tab(
                        'effort',
                        t('agentInput.effort.title'),
                        props.availableEffortLevels.find((level) => level.key === props.effortLevelKey)?.name,
                    )}
            </View>
            <ScrollView key={active} style={styles.list} keyboardShouldPersistTaps="handled">
                {active === 'permission' && (
                    <View role="radiogroup" accessibilityLabel={permissionTitle}>
                        {props.availableModes.map((mode) => (
                            <AgentInputRadioOption
                                key={mode.key}
                                label={props.withSandboxSuffix(mode.name, mode.key)}
                                description={mode.description ?? undefined}
                                selected={props.permissionModeKey === mode.key}
                                onPress={() =>
                                    props.onPermissionModeChange
                                        ? props.onPermissionModeChange(mode)
                                        : props.onDismiss()
                                }
                            />
                        ))}
                    </View>
                )}
                {active === 'model' && (
                    <View role="radiogroup" accessibilityLabel={t('agentInput.model.title')}>
                        {props.availableModels.length ? (
                            props.availableModels.map((model) => (
                                <AgentInputRadioOption
                                    key={model.key}
                                    label={model.name}
                                    selected={props.modelModeKey === model.key}
                                    onPress={() => {
                                        hapticsLight();
                                        props.onModelModeChange?.(model);
                                        props.onDismiss();
                                    }}
                                />
                            ))
                        ) : (
                            <Text style={styles.empty}>{t('agentInput.model.configureInCli')}</Text>
                        )}
                    </View>
                )}
                {active === 'effort' && (
                    <View role="radiogroup" accessibilityLabel={t('agentInput.effort.title')}>
                        {props.availableEffortLevels.map((level) => (
                            <AgentInputRadioOption
                                key={level.key}
                                label={level.name}
                                selected={props.effortLevelKey === level.key}
                                onPress={() => {
                                    hapticsLight();
                                    props.onEffortLevelChange?.(level);
                                    props.onDismiss();
                                }}
                            />
                        ))}
                    </View>
                )}
            </ScrollView>
        </ChoiceSheet>
    );
});
const styles = StyleSheet.create((theme) => ({
    tabs: {
        flexDirection: 'row',
        gap: 6,
        marginHorizontal: 12,
        marginBottom: 8,

        borderRadius: 14,
    },
    tab: {
        flex: 1,
        minWidth: 0,
        minHeight: 54,
        justifyContent: 'center',
        alignItems: 'center',
        paddingHorizontal: 5,
        paddingVertical: 5,
        borderRadius: 10,
        borderWidth: 1,
        borderColor: getComposerOverlayVisuals(theme).borderColor,
        backgroundColor: getComposerOverlayVisuals(theme).backgroundColor,
    },
    active: { borderColor: theme.colors.accent, backgroundColor: getComposerOverlayVisuals(theme).muted },
    activeValue: { color: getComposerOverlayVisuals(theme).accent, ...Typography.default('semiBold') },
    title: { fontSize: 14, textAlign: 'center', color: theme.colors.text, ...Typography.default('semiBold') },
    value: {
        fontSize: 12,
        textAlign: 'center',
        maxWidth: '100%',
        marginTop: 3,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    list: { flexShrink: 1, paddingHorizontal: 12 },
    empty: { fontSize: 14, padding: 16, color: theme.colors.textSecondary, ...Typography.default() },
}));
