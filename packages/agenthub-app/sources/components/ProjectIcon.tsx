import * as React from 'react';
import { StyleProp, View, ViewStyle } from 'react-native';
import Ionicons from '@expo/vector-icons/Ionicons';
import Svg, { Defs, LinearGradient, Path, Stop } from 'react-native-svg';
import { FOLDER_PALETTES, getProjectIconDefinition } from '@/utils/projectIcons';

interface ProjectIconProps {
    icon: string;
    size: number;
    style?: StyleProp<ViewStyle>;
}

export const ProjectIcon = React.memo(function ProjectIcon({ icon, size, style }: ProjectIconProps) {
    const definition = getProjectIconDefinition(icon);
    const colors = FOLDER_PALETTES[definition.folder];
    // Web renders all gradients in the same document, including the edit preview.
    const id = React.useId().replace(/[^a-zA-Z0-9_-]/g, '');
    return (
        <View style={[{ width: size, height: size }, style]} pointerEvents="none">
            <Svg width={size} height={size} viewBox="0 0 48 48" accessible={false}>
                <Defs>
                    <LinearGradient id={`back${id}`} x1="0%" y1="0%" x2="28%" y2="100%">
                        <Stop offset="0" stopColor={colors.front} />
                        <Stop offset="1" stopColor={colors.back} />
                    </LinearGradient>
                    <LinearGradient id={`face${id}`} x1="20%" y1="0%" x2="75%" y2="100%">
                        <Stop offset="0" stopColor={colors.highlight} />
                        <Stop offset="1" stopColor={colors.front} />
                    </LinearGradient>
                </Defs>
                <Path
                    d="M1 12Q1 6 7 6H19Q22 6 24 9L25 10Q26 12 29 12H38Q44 12 44 18L41 35Q40 41 35 41H7Q1 41 1 35Z"
                    fill={`url(#back${id})`}
                />
                <Path
                    d="M4 36L9 19Q10 15 15 15H42Q48 15 47 21L44 35Q43 41 37 41H8Q3 41 4 36Z"
                    fill={`url(#face${id})`}
                    stroke="#FFFFFF"
                    strokeOpacity={0.42}
                    strokeWidth={0.6}
                />
            </Svg>
            <View
                style={{
                    position: 'absolute',
                    left: size * 0.08,
                    top: size * 0.32,
                    width: size * 0.92,
                    height: size * 0.53,
                    alignItems: 'center',
                    justifyContent: 'center',
                }}
            >
                <Ionicons
                    name={definition.icon as keyof typeof Ionicons.glyphMap}
                    allowFontScaling={false}
                    size={Math.round(size * 0.39)}
                    color={colors.ink}
                />
            </View>
        </View>
    );
});
