import React from 'react';
import { View, type ViewStyle } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { LinearGradient } from 'expo-linear-gradient';
import type { Theme } from '@/theme';
import type { getAmberRaisedButtonVisuals } from './amberVisuals';

type Visuals = ReturnType<typeof getAmberRaisedButtonVisuals>;
export function amberFrameStyle(theme: Theme, amber: Visuals): ViewStyle {
    return {
        backgroundColor: theme.colors.accent,
        borderColor: amber.borderColor,
        borderWidth: 1,
        overflow: 'hidden',
        shadowColor: amber.shadowColor,
        shadowOpacity: theme.dark ? 0.38 : 0.22,
        shadowRadius: 9,
        shadowOffset: { width: 0, height: 4 },
        elevation: 2,
    };
}

export function AmberRaisedFill({ visuals: amberVisuals }: { visuals: Visuals }) {
    return (
        <>
            <LinearGradient
                pointerEvents="none"
                colors={amberVisuals.colors}
                start={{ x: 0.14, y: 0 }}
                end={{ x: 0.9, y: 1 }}
                style={StyleSheet.absoluteFill}
            />
            <View
                pointerEvents="none"
                style={{
                    position: 'absolute',
                    top: 2,
                    left: 8,
                    right: 8,
                    height: 6,
                    borderRadius: 6,
                    backgroundColor: amberVisuals.highlightColor,
                }}
            />
            <View
                pointerEvents="none"
                style={{
                    position: 'absolute',
                    top: 9,
                    left: 11,
                    right: 11,
                    height: 10,
                    borderRadius: 10,
                    backgroundColor: amberVisuals.secondaryHighlightColor,
                }}
            />
        </>
    );
}
