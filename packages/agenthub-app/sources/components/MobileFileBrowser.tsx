import { RetainedListPane } from './RetainedListPane';
import React from 'react';
import { View, StyleSheet } from 'react-native';

// Keep native scroll geometry intact while the document covers the tree.
export function MobileFileBrowser({
    children,
    preview,
}: {
    children: React.ReactNode;
    preview: React.ReactElement | null;
}) {
    const hidden = !!preview;
    return (
        <View style={{ flex: 1 }}>
            <RetainedListPane hidden={hidden}>{children}</RetainedListPane>
            {preview && (
                <View style={StyleSheet.absoluteFill} accessibilityViewIsModal>
                    {preview}
                </View>
            )}
        </View>
    );
}
