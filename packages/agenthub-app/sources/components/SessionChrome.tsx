import * as React from 'react';
import { Image, StyleSheet, View } from 'react-native';
import Svg, { Defs, LinearGradient, Path, Stop } from 'react-native-svg';
import { useUnistyles } from 'react-native-unistyles';
import { getSessionSurfaces } from './sessionListVisuals';

// Keep the texture off the scrolling list. Both edges use the same pearl folds,
// rotated at the bottom so the focus moves from upper right to lower left.
export const SessionChrome = React.memo(({ edge }: { edge: 'top' | 'search' | 'bottom' }) => {
    const { theme } = useUnistyles();
    const gradient = `pearl-${edge}`;
    return (
        <View
            pointerEvents="none"
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            style={[StyleSheet.absoluteFill, { backgroundColor: getSessionSurfaces(theme).chrome }]}
        >
            {theme.dark ? (
                <Image
                    source={require('@/assets/images/session-graphite.png')}
                    accessible={false}
                    style={styles.grain}
                    resizeMode="repeat"
                    fadeDuration={0}
                />
            ) : (
                edge !== 'search' && (
                    <Svg
                        width="100%"
                        height="100%"
                        viewBox="0 0 420 100"
                        preserveAspectRatio="none"
                        style={edge === 'bottom' ? styles.flipped : undefined}
                    >
                        <Defs>
                            <LinearGradient id={gradient} x1="0%" y1="0%" x2="100%" y2="0%">
                                <Stop offset="0" stopColor="#D7E1EF" stopOpacity="0" />
                                <Stop offset="0.46" stopColor="#D7E1EF" stopOpacity="0.48" />
                                <Stop offset="0.88" stopColor="#CED9EA" stopOpacity="0.55" />
                                <Stop offset="1" stopColor="#D7E1EF" stopOpacity="0.24" />
                            </LinearGradient>
                        </Defs>
                        <Path
                            d="M106 44 C208 83 221 9 289 42 S385 41 442 -5"
                            fill="none"
                            stroke={`url(#${gradient})`}
                            strokeWidth={13}
                            opacity={0.2}
                        />
                        <Path
                            d="M108 54 C213 81 222 14 292 50 S393 46 445 5"
                            fill="none"
                            stroke={`url(#${gradient})`}
                            strokeWidth={2}
                            opacity={0.48}
                        />
                        <Path
                            d="M171 70 C244 64 239 30 296 67 S389 60 435 27"
                            fill="none"
                            stroke={`url(#${gradient})`}
                            strokeWidth={7}
                            opacity={0.3}
                        />
                        <Path
                            d="M180 76 C243 66 239 40 295 75 S397 62 440 35"
                            fill="none"
                            stroke={`url(#${gradient})`}
                            strokeWidth={2}
                            opacity={0.52}
                        />
                    </Svg>
                )
            )}
        </View>
    );
});

const styles = StyleSheet.create({
    grain: { width: '100%', height: '100%' },
    flipped: { transform: [{ rotate: '180deg' }] },
});
