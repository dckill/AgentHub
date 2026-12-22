import { getComposerOverlayVisuals } from './composerVisuals';
import Octicons from '@expo/vector-icons/Octicons';
import Ionicons from '@expo/vector-icons/Ionicons';
import * as React from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { hapticsLight } from './haptics';
import { t } from '@/text';

interface AttachmentMenuProps {
    onProjectFiles: () => void;
    onLocalFiles: () => void;
}

const ITEM_HEIGHT = 48;

const stylesheet = StyleSheet.create((theme) => ({
    item: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 16,
        minHeight: ITEM_HEIGHT,
        gap: 10,
    },
    divider: {
        height: StyleSheet.hairlineWidth,
        marginHorizontal: 16,
        backgroundColor: getComposerOverlayVisuals(theme).divider,
    },
    iconContainer: {
        width: 32,
        height: 32,
        borderRadius: 10,
        backgroundColor: getComposerOverlayVisuals(theme).muted,
        alignItems: 'center',
        justifyContent: 'center',
    },
    label: {
        fontSize: 14,
        color: theme.colors.text,
        flexShrink: 1,
        ...Typography.default('semiBold'),
    },
}));

export const AttachmentMenu = React.memo((props: AttachmentMenuProps) => {
    const styles = stylesheet;
    const { theme } = useUnistyles();

    return (
        <View accessibilityRole="menu" accessibilityLabel={t('attachmentMenu.projectFiles')}>
            <Pressable
                accessibilityRole="menuitem"
                onPress={() => {
                    hapticsLight();
                    props.onProjectFiles();
                }}
                style={({ pressed }) => ({
                    minHeight: ITEM_HEIGHT,
                    backgroundColor: pressed ? getComposerOverlayVisuals(theme).pressed : 'transparent',
                })}
            >
                <View style={styles.item}>
                    <View style={styles.iconContainer}>
                        <Octicons name="repo" size={15} color={getComposerOverlayVisuals(theme).accent} />
                    </View>
                    <Text style={styles.label}>{t('attachmentMenu.projectFiles')}</Text>
                </View>
            </Pressable>
            <View pointerEvents="none" style={styles.divider} />
            <Pressable
                accessibilityRole="menuitem"
                onPress={() => {
                    hapticsLight();
                    props.onLocalFiles();
                }}
                style={({ pressed }) => ({
                    minHeight: ITEM_HEIGHT,
                    backgroundColor: pressed ? getComposerOverlayVisuals(theme).pressed : 'transparent',
                })}
            >
                <View style={styles.item}>
                    <View style={styles.iconContainer}>
                        <Ionicons name="image-outline" size={15} color={getComposerOverlayVisuals(theme).accent} />
                    </View>
                    <Text style={styles.label}>{t('attachmentMenu.localFiles')}</Text>
                </View>
            </Pressable>
        </View>
    );
});
