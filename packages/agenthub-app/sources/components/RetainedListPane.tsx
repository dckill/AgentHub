import React from 'react';
import { Platform, View } from 'react-native';

// Keep the original viewport size: collapsing it to zero can reset native scroll offsets.
export function RetainedListPane({ hidden, children }: React.PropsWithChildren<{ hidden: boolean }>) {
    return (
        <View
            collapsable={false}
            {...(Platform.OS === 'web' && hidden ? { inert: true } : {})}
            style={{ flex: 1, opacity: hidden ? 0 : 1 }}
            pointerEvents={hidden ? 'none' : 'auto'}
            accessibilityElementsHidden={hidden}
            importantForAccessibility={hidden ? 'no-hide-descendants' : 'auto'}
        >
            {children}
        </View>
    );
}
