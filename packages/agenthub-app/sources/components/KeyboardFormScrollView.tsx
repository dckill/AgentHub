import React from 'react';
import { Platform, ScrollView, type ScrollViewProps } from 'react-native';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';

export function KeyboardFormScrollView(props: ScrollViewProps) {
    if (Platform.OS === 'web') return <ScrollView {...props} />;
    return <KeyboardAwareScrollView bottomOffset={16} keyboardShouldPersistTaps="handled" {...props} />;
}
