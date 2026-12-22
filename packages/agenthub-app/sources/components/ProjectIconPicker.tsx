import * as React from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import {
    FOLDER_COLORS,
    FOLDER_PALETTES,
    getProjectIconDefinition,
    projectIconId,
    PROJECT_ICON_CHOICES,
} from '@/utils/projectIcons';
import { getCurrentLanguage, t } from '@/text';
import { projectFolderLabels } from '@/text/projectFolderLabels';

interface ProjectIconPickerProps {
    selectedIcon: string;
    onSelect: (icon: string) => void;
}

export const ProjectIconPicker = React.memo(({ selectedIcon, onSelect }: ProjectIconPickerProps) => {
    const { theme } = useUnistyles();
    const labels = projectFolderLabels[getCurrentLanguage()];
    const selected = getProjectIconDefinition(selectedIcon);
    const palette = FOLDER_PALETTES[selected.folder];
    return (
        <>
            <ScrollView
                horizontal
                style={styles.colors}
                keyboardShouldPersistTaps="handled"
                showsHorizontalScrollIndicator={false}
            >
                {FOLDER_COLORS.map((color) => {
                    const active = selected.folder === color;
                    const swatch = FOLDER_PALETTES[color];
                    return (
                        <Pressable
                            key={color}
                            accessibilityRole="button"
                            accessibilityLabel={labels.colors[color]}
                            accessibilityState={{ selected: active }}
                            aria-pressed={active}
                            onPress={() => onSelect(projectIconId(selected.id, color))}
                            style={styles.colorButton}
                        >
                            <View
                                style={[
                                    styles.swatch,
                                    { backgroundColor: swatch.front, borderColor: active ? swatch.ink : swatch.back },
                                ]}
                            >
                                {active && <Ionicons name="checkmark" size={18} color={swatch.ink} />}
                            </View>
                        </Pressable>
                    );
                })}
            </ScrollView>
            <ScrollView
                style={styles.scrollView}
                contentContainerStyle={styles.grid}
                keyboardShouldPersistTaps="handled"
            >
                {PROJECT_ICON_CHOICES.map((icon) => {
                    const isSelected = icon.id === selected.id;
                    return (
                        <Pressable
                            key={icon.id}
                            onPress={() => onSelect(projectIconId(icon.id, selected.folder))}
                            style={[
                                styles.iconButton,
                                isSelected && {
                                    backgroundColor: palette.front,
                                    borderColor: palette.ink,
                                    borderWidth: 1,
                                },
                            ]}
                            accessibilityRole="button"
                            accessibilityLabel={t('project.selectIconAccessibility', {
                                icon: icon.id.slice('icon:'.length),
                            })}
                            accessibilityState={{ selected: isSelected }}
                            aria-pressed={isSelected}
                        >
                            <Ionicons
                                name={icon.icon as keyof typeof Ionicons.glyphMap}
                                size={24}
                                color={isSelected ? palette.ink : theme.colors.textSecondary}
                            />
                        </Pressable>
                    );
                })}
            </ScrollView>
        </>
    );
});

const styles = StyleSheet.create((theme) => ({
    colors: {
        flexGrow: 0,
        flexShrink: 0,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    colorButton: {
        width: 44,
        height: 48,
        alignItems: 'center',
        justifyContent: 'center',
    },
    swatch: {
        width: 28,
        height: 28,
        borderRadius: 14,
        borderWidth: 1,
        justifyContent: 'center',
        alignItems: 'center',
    },
    scrollView: { flex: 1 },
    grid: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        padding: 4,
    },
    iconButton: {
        width: 48,
        height: 48,
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 10,
        margin: 2,
    },
}));
