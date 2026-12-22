import React from 'react';
import { vi } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import { lightTheme } from '@/theme';

const dimensions = { width: 360, height: 760, scale: 2, fontScale: 1.15 };
const insets = { top: 24, bottom: 20, left: 0, right: 0 };
const listener = () => ({ remove: vi.fn() });
export const router = {
    push: vi.fn(),
    replace: vi.fn(),
    back: vi.fn(),
    setParams: vi.fn(),
    canGoBack: () => true,
};
export const routeParams: Record<string, string> = {};
const stack = Object.assign(({ children }: React.PropsWithChildren) => children, { Screen: 'Screen' });
const styles = {
    create: (fn: any) => (typeof fn === 'function' ? fn(lightTheme, { insets, screen: dimensions }) : fn),
    hairlineWidth: 0.5,
    flatten: (s: any) => (Array.isArray(s) ? Object.assign({}, ...s) : s),
    configure: vi.fn(),
};
const navigation = { setOptions: vi.fn(), addListener: () => vi.fn(), isFocused: () => true };
const hostNames = (names: string) => Object.fromEntries(names.split(' ').map((name) => [name, name]));
class MemoryStorage {
    private data = new Map<string, string>();
    set(key: string, value: string) {
        this.data.set(key, value);
    }
    getString(key: string) {
        return this.data.get(key);
    }
    getBoolean(key: string) {
        return this.data.get(key);
    }
    delete(key: string) {
        this.data.delete(key);
    }
    clearAll() {
        this.data.clear();
    }
    contains(key: string) {
        return this.data.has(key);
    }
}
function List(props: any) {
    const {
        data,
        renderItem,
        ListHeaderComponent: header,
        ListFooterComponent: footer,
        ListEmptyComponent: empty,
    } = props;
    const slot = (value: any) => (typeof value === 'function' ? React.createElement(value) : value);
    return React.createElement(
        'List',
        { onScroll: props.onScroll, onEndReached: props.onEndReached },
        slot(header),
        data?.length
            ? data.map((item: any, index: number) =>
                  React.createElement(
                      React.Fragment,
                      { key: props.keyExtractor?.(item, index) ?? index },
                      renderItem({ item, index }),
                  ),
              )
            : slot(empty),
        slot(footer),
    );
}

export function installNativeHost() {
    vi.stubGlobal('__DEV__', false);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal(
        'fetch',
        vi.fn(async () => {
            throw new Error('No external network in native tests');
        }),
    );
    vi.doMock('react-native', () => ({
        ...hostNames(
            'ActivityIndicator Text View Pressable Modal SafeAreaView ScrollView TextInput KeyboardAvoidingView TouchableOpacity TouchableWithoutFeedback Image Switch StatusBar',
        ),
        Platform: { OS: 'android', Version: 36, select: (options: any) => options.android ?? options.default },
        Dimensions: { get: () => dimensions, addEventListener: listener },
        useWindowDimensions: () => dimensions,
        FlatList: List,
        useAnimatedValue: (value: number) => value,
        Animated: { View: 'AnimatedView' },
        StyleSheet: styles,
        AppState: { currentState: 'active', addEventListener: listener },
        Appearance: { getColorScheme: () => 'light', addChangeListener: listener },
        Keyboard: { addListener: listener, dismiss: vi.fn() },
        BackHandler: { addEventListener: listener },
        PixelRatio: { get: () => 2 },
        Linking: { openURL: vi.fn(), addEventListener: listener },
        I18nManager: { isRTL: false },
        Alert: { alert: vi.fn() },
        LayoutAnimation: { configureNext: vi.fn() },
    }));
    vi.doMock('react-native-mmkv', () => ({ MMKV: MemoryStorage }));
    vi.doMock('react-native-device-info', () => ({ getDeviceType: () => 'Handset' }));
    vi.doMock('react-native-unistyles', () => ({
        StyleSheet: styles,
        useUnistyles: () => ({ theme: lightTheme, rt: { insets } }),
        UnistylesRuntime: {
            themeName: 'light',
            setRootViewBackgroundColor: vi.fn(),
            setTheme: vi.fn(),
            setAdaptiveThemes: vi.fn(),
        },
    }));
    vi.doMock('react-native-safe-area-context', () => ({
        useSafeAreaInsets: () => insets,
        initialWindowMetrics: { insets, frame: dimensions },
        SafeAreaProvider: 'Provider',
    }));
    vi.doMock('react-native-reanimated', () => ({
        default: {
            createAnimatedComponent: (component: any) => component,
            View: 'AnimatedView',
            Text: 'AnimatedText',
            ScrollView: 'ScrollView',
        },
        useSharedValue: (v: any) => React.useRef({ value: v }).current,
        useAnimatedStyle: () => ({}),
        useReducedMotion: () => true,
        useAnimatedRef: () => React.useRef(null),
        withTiming: (v: any) => v,
        withSpring: (v: any) => v,
        withRepeat: (v: any) => v,
        Easing: { out: vi.fn(), inOut: vi.fn(), quad: vi.fn(), linear: vi.fn() },
    }));
    vi.doMock('react-native-worklets', () => ({ runOnJS: (fn: unknown) => fn }));
    vi.doMock('react-native-gesture-handler', () => ({
        GestureDetector: 'GestureDetector',
        ScrollView: 'ScrollView',
        GestureHandlerRootView: 'Root',
        Gesture: {},
    }));
    vi.doMock('react-native-screen-transitions', () => ({
        default: { createTransitionableStackNavigator: () => ({ Navigator: stack }) },
    }));
    vi.doMock('react-native-keyboard-controller', () => ({
        KeyboardAvoidingView: 'KeyboardView',
        KeyboardProvider: 'Provider',
        useKeyboardHandler: vi.fn(),
        useKeyboardState: () => ({ isVisible: false }),
        useReanimatedKeyboardAnimation: () => ({ height: { value: 0 }, progress: { value: 0 } }),
    }));
    vi.doMock('react-native-quick-base64', () => ({
        fromByteArray: (v: Uint8Array) => Buffer.from(v).toString('base64'),
        toByteArray: (v: string) => new Uint8Array(Buffer.from(v, 'base64')),
    }));
    vi.doMock('react-native-typography', () => ({ iOSUIKit: {} }));
    vi.doMock('react-native-svg', () => ({
        default: 'Svg',
        ...hostNames('Svg Circle ClipPath Defs G Line LinearGradient Path Rect Stop SvgXml Text'),
    }));
    vi.doMock('@react-navigation/native', () => ({
        useIsFocused: () => true,
        useNavigation: () => navigation,
        useFocusEffect: vi.fn(),
        useRoute: () => ({ params: routeParams }),
        DarkTheme: { colors: {} },
        DefaultTheme: { colors: {} },
        ThemeProvider: 'Theme',
    }));
    vi.doMock('expo-router', () => ({
        useRouter: () => router,
        useLocalSearchParams: () => routeParams,
        useGlobalSearchParams: () => routeParams,
        useNavigation: () => navigation,
        ErrorBoundary: 'Boundary',
        Stack: stack,
        Link: 'Link',
        Redirect: 'Redirect',
        Slot: 'Slot',
        useFocusEffect: vi.fn(),
        usePathname: () => '/',
        useSegments: () => [],
        withLayoutContext: () => stack,
    }));
    vi.doMock('expo-constants', () => ({
        default: { expoConfig: { version: '1.0.0', extra: { app: { variant: 'production' } } } },
    }));
    vi.doMock('expo-modules-core', () => ({ requireOptionalNativeModule: () => null }));
    vi.doMock('expo-localization', () => ({ getLocales: () => [{ languageCode: 'en', languageTag: 'en-US' }] }));
    vi.doMock('expo-crypto', () => ({
        randomUUID,
        getRandomBytes: randomBytes,
        getRandomBytesAsync: async (n: number) => randomBytes(n),
    }));
    vi.doMock('expo-glass-effect', () => ({ GlassView: 'GlassView', isGlassEffectAPIAvailable: () => false }));
    vi.doMock('expo-notifications', () => ({
        AndroidImportance: { MAX: 5 },
        setNotificationChannelAsync: vi.fn(),
        setNotificationHandler: vi.fn(),
        addNotificationResponseReceivedListener: listener,
    }));
    vi.doMock('expo-splash-screen', () => ({
        setOptions: vi.fn(),
        preventAutoHideAsync: async () => {},
        hideAsync: async () => {},
    }));
    vi.doMock('expo-file-system/legacy', () => ({
        cacheDirectory: 'file:///cache/',
        readAsStringAsync: async (uri: string) => uri,
        EncodingType: { Base64: 'base64' },
    }));
    vi.doMock('expo-system-ui', () => ({ setBackgroundColorAsync: async () => {} }));
    vi.doMock('expo-camera', () => ({
        CameraView: { isModernBarcodeScannerAvailable: false },
        useCameraPermissions: () => [null, vi.fn()],
    }));
    vi.doMock('@expo/ui/swift-ui', () => ({
        Button: 'Button',
        Host: 'Host',
        ContextMenu: Object.assign(stack, { Items: 'Items', Trigger: 'Trigger' }),
    }));
    vi.doMock('expo-asset', () => ({
        Asset: { fromModule: (uri: string) => ({ uri, downloadAsync: async () => {} }) },
    }));
    vi.doMock('expo-application', () => ({ applicationId: 'test', nativeApplicationVersion: '1.0.0' }));
    vi.doMock('@shopify/flash-list', () => ({ FlashList: List }));
    vi.doMock('@more-tech/react-native-libsodium', async () => await import('libsodium-wrappers'));
    for (const [name, component] of Object.entries({
        'expo-blur': 'BlurView',
        'expo-linear-gradient': 'LinearGradient',
        'expo-image': 'Image',
        'expo-status-bar': 'StatusBar',
        'expo-router/drawer': 'Drawer',
        'expo-router/html': 'ScrollViewStyleReset',
        'react-native-webview': 'WebView',
        '@expo/vector-icons/Ionicons': 'Ionicons',
        '@expo/vector-icons/Octicons': 'Octicons',
        '@react-native-masked-view/masked-view': 'MaskedView',
    }))
        vi.doMock(name, () => ({ default: component, [component]: component }));
    for (const name of [
        'expo-file-system',
        'expo-device',
        'expo-clipboard',
        'expo-haptics',
        'expo-font',
        'expo-web-browser',
        'expo-store-review',
        'expo-secure-store',
        'expo-screen-capture',
        'expo-local-authentication',
        'expo-intent-launcher',
        '@shopify/react-native-skia',
        'rn-encryption',
    ])
        vi.doMock(name, () => ({}));
}
