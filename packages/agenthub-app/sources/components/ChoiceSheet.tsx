import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { getComposerOverlayVisuals } from './composerVisuals';
import * as React from 'react';
import { Keyboard, Modal, Pressable, Text, View, useWindowDimensions } from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { t } from '@/text';
import { Typography } from '@/constants/Typography';

type ChoiceSheetProps = React.PropsWithChildren<{
    title: string;
    onDismiss: () => void;
    stableHeight?: boolean;
}>;

export function ChoiceSheet({ title, onDismiss, children, stableHeight }: ChoiceSheetProps) {
    const { theme } = useUnistyles();
    const { height, width } = useWindowDimensions();
    const insets = useSafeAreaInsets();
    const wide = width >= 700;
    const bottom = wide ? 14 : Math.max(12, insets.bottom);
    React.useEffect(() => {
        Keyboard.dismiss();
    }, []);
    return (
        <Modal
            transparent
            animationType="fade"
            onRequestClose={onDismiss}
            statusBarTranslucent
            navigationBarTranslucent
        >
            <KeyboardAvoidingView
                automaticOffset
                behavior="padding"
                style={[styles.frame, { paddingTop: insets.top + 12, justifyContent: wide ? 'center' : 'flex-end' }]}
            >
                {/* Click-away backdrop */}
                <Pressable
                    accessible={false}
                    tabIndex={-1}
                    accessibilityElementsHidden
                    importantForAccessibility="no-hide-descendants"
                    style={styles.scrim}
                    onPress={onDismiss}
                />
                <View
                    accessibilityViewIsModal
                    style={[
                        styles.sheet,
                        { paddingBottom: bottom, maxHeight: height * 0.82 },
                        wide && { borderRadius: 20 },
                        stableHeight && { height: Math.min(472 + bottom, height * 0.82) },
                    ]}
                >
                    <View style={styles.header}>
                        <Text accessibilityRole="header" style={styles.heading}>
                            {title}
                        </Text>
                        <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={t('common.close')}
                            onPress={onDismiss}
                            style={styles.close}
                        >
                            <Ionicons name="close" size={22} color={theme.colors.textSecondary} />
                        </Pressable>
                    </View>
                    {children}
                </View>
            </KeyboardAvoidingView>
        </Modal>
    );
}
const styles = StyleSheet.create((theme) => ({
    frame: { flex: 1, alignItems: 'center' },
    scrim: {
        position: 'absolute',
        top: 0,
        bottom: 0,
        left: 0,
        right: 0,
        backgroundColor: theme.dark ? 'rgba(0,0,0,0.55)' : 'rgba(15,24,30,0.30)',
    },
    sheet: {
        width: '100%',
        maxWidth: 600,
        flexShrink: 1,
        overflow: 'hidden',
        borderTopLeftRadius: 20,
        borderTopRightRadius: 20,
        backgroundColor: getComposerOverlayVisuals(theme).backgroundColor,
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingLeft: 20,
        paddingRight: 8,
        paddingTop: 6,
        paddingBottom: 4,
    },
    heading: { flex: 1, fontSize: 18, color: theme.colors.text, ...Typography.default('semiBold') },
    close: { height: 44, width: 44, alignItems: 'center', justifyContent: 'center' },
}));
