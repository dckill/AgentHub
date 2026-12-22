import { getComposerOverlayVisuals } from './composerVisuals';
import * as React from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';

interface AgentInputRadioOptionProps {
    label: string;
    description?: string;
    selected: boolean;
    onPress: () => void;
}

const stylesheet = StyleSheet.create((theme) => ({
    option: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        minHeight: 44,
        marginVertical: 3,
        borderWidth: 1,
        borderColor: 'transparent',
        borderRadius: 10,
        paddingHorizontal: 12,
        paddingVertical: 12,
    },
    selected: {
        backgroundColor: getComposerOverlayVisuals(theme).muted,
        borderColor: getComposerOverlayVisuals(theme).borderColor,
    },
    selectedLabel: { ...Typography.default('semiBold') },
    optionPressed: {
        backgroundColor: getComposerOverlayVisuals(theme).pressed,
    },
    radio: {
        width: 16,
        height: 16,
        borderRadius: 8,
        borderWidth: 2,
        alignItems: 'center',
        justifyContent: 'center',
        marginRight: 12,
        marginTop: 2,
    },
    radioSelected: {
        borderColor: getComposerOverlayVisuals(theme).accent,
    },
    radioUnselected: {
        borderColor: theme.colors.textMuted,
    },
    radioDot: {
        width: 6,
        height: 6,
        borderRadius: 3,
        backgroundColor: getComposerOverlayVisuals(theme).accent,
    },
    content: {
        flex: 1,
    },
    label: {
        fontSize: 15,
        lineHeight: 21,
        color: theme.colors.text,
        ...Typography.default(),
    },
    description: {
        fontSize: 13,
        lineHeight: 18,
        marginTop: 3,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
}));

export function AgentInputRadioOption({ label, description, selected, onPress }: AgentInputRadioOptionProps) {
    const styles = stylesheet;

    return (
        <Pressable
            accessibilityRole="radio"
            accessibilityLabel={label}
            accessibilityHint={description}
            accessibilityState={{ checked: selected }}
            aria-checked={selected}
            onPress={onPress}
            style={({ pressed }) => [styles.option, selected && styles.selected, pressed && styles.optionPressed]}
        >
            <View style={[styles.radio, selected ? styles.radioSelected : styles.radioUnselected]}>
                {selected && <View style={styles.radioDot} />}
            </View>
            <View style={styles.content}>
                <Text style={[styles.label, selected && styles.selectedLabel]}>{label}</Text>
                {description && <Text style={styles.description}>{description}</Text>}
            </View>
        </Pressable>
    );
}
