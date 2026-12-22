import React, { useRef } from 'react';
import { View, Text, ScrollView, ActivityIndicator, Platform, Pressable } from 'react-native';
import { isTauri } from '@/utils/isTauri';
import Ionicons from '@expo/vector-icons/Ionicons';
import { useRouter } from 'expo-router';
import { useFocusEffect } from '@react-navigation/native';
import { useAuth } from '@/auth/AuthContext';
import { RoundButton } from '@/components/RoundButton';
import { Typography } from '@/constants/Typography';
import { encodeBase64 } from '@/encryption/base64';
import { prepareAuthKeyPair, authQRStart, type QRAuthKeyPair } from '@/auth/authQRStart';
import { authQRWait, PairingResponseError } from '@/auth/authQRWait';
import { HttpStatusError } from '@/utils/time';
import { getCurrentLanguage, t } from '@/text';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { QRCode } from '@/components/qr/QRCode';
import { getPostAuthLoginRoute, shouldRunRestoreQrAuth } from '@/auth/loginFlow';

const stylesheet = StyleSheet.create((theme) => ({
    scrollView: {
        flex: 1,
        backgroundColor: theme.colors.surface,
    },
    container: {
        flex: 1,
        alignItems: 'center',
        paddingHorizontal: 24,
    },
    secondInstructionText: {
        fontSize: 16,
        color: theme.colors.textSecondary,
        marginBottom: 20,
        marginTop: 30,
        ...Typography.default(),
    },
}));

export default function Restore() {
    const { theme } = useUnistyles();
    const styles = stylesheet;
    const auth = useAuth();
    const router = useRouter();
    const [attempt, retry] = React.useReducer((count: number) => count + 1, 0);
    const [failure, setFailure] = React.useState<string | null>(null);
    const [visibleKeypair, setVisibleKeypair] = React.useState<QRAuthKeyPair | null>(null);
    const browser = Platform.OS === 'web' && !isTauri();
    const [remember, setRemember] = React.useState(browser);
    const rememberRef = useRef(remember);
    rememberRef.current = remember;
    const login = useRef(auth.login);
    login.current = auth.login;
    const chinese = getCurrentLanguage().startsWith('zh');
    useFocusEffect(
        React.useCallback(() => {
            if (!shouldRunRestoreQrAuth({ isAuthenticated: auth.isAuthenticated, isFocused: true })) return;
            const controller = new AbortController();
            const { signal } = controller;
            setFailure(null);
            setVisibleKeypair(null);
            const run = async () => {
                let stage = 'QR-START';
                try {
                    const keypair = await prepareAuthKeyPair();
                    if (signal.aborted) return;
                    if (!(await authQRStart(keypair, signal))) throw new Error();
                    if (signal.aborted) return;
                    setVisibleKeypair(keypair);
                    stage = 'QR-WAIT';
                    const credentials = await authQRWait(keypair, undefined, undefined, signal);
                    if (signal.aborted || !credentials) return;
                    setVisibleKeypair(null);
                    stage = 'QR-LOGIN';
                    await login.current(credentials.token, encodeBase64(credentials.secret, 'base64url'), {
                        restoreExistingAccount: true,
                        rememberBrowser: rememberRef.current,
                    });
                    if (!signal.aborted) router.replace(getPostAuthLoginRoute());
                } catch (error) {
                    if (signal.aborted) return;
                    setVisibleKeypair(null);
                    const status = error instanceof HttpStatusError ? error.status : null;
                    if (status === 410 && attempt === 0) {
                        retry();
                        return;
                    }
                    const reason =
                        error instanceof PairingResponseError
                            ? chinese
                                ? '无法解密手机返回的授权，请重新扫码。'
                                : 'Could not read the approval. Scan a new code.'
                            : status === 410
                              ? chinese
                                  ? '二维码已失效，请换码。'
                                  : 'This code expired. Request a new one.'
                              : stage === 'QR-LOGIN'
                                ? chinese
                                    ? '手机已授权，网页初始化失败。'
                                    : 'Approved on mobile. Web initialization failed.'
                                : chinese
                                  ? '配对请求失败，请检查连接并重试。'
                                  : 'Pairing request failed. Check your connection and retry.';
                    setFailure(reason + ' (' + stage + (status ? ' ' + status : '') + ')');
                }
            };
            void run();
            return () => controller.abort();
        }, [auth.isAuthenticated, router, attempt, chinese]),
    );

    return (
        <ScrollView style={styles.scrollView} contentContainerStyle={{ flexGrow: 1 }}>
            <View style={styles.container}>
                <View style={{ justifyContent: 'flex-end' }}>
                    <Text style={styles.secondInstructionText}>
                        {chinese
                            ? '在手机上打开 AgentHub，进入「设置 → 账号 → 链接新设备」，扫描下方二维码。'
                            : 'Open AgentHub on your phone. In Settings → Account, choose Link New Device and scan this code.'}
                    </Text>
                </View>
                {failure && (
                    <View>
                        <Text accessibilityRole="alert" style={styles.secondInstructionText}>
                            {failure}
                        </Text>
                        <RoundButton title={t('common.retry')} onPress={retry} />
                    </View>
                )}
                {!visibleKeypair && !failure && (
                    <View
                        style={{
                            width: 200,
                            height: 200,
                            backgroundColor: theme.colors.surface,
                            alignItems: 'center',
                            justifyContent: 'center',
                        }}
                    >
                        <ActivityIndicator size="small" color={theme.colors.text} />
                    </View>
                )}
                {visibleKeypair && (
                    <QRCode
                        data={'agenthub:///account?' + encodeBase64(visibleKeypair.publicKey, 'base64url')}
                        size={300}
                        foregroundColor={'black'}
                        backgroundColor={'white'}
                    />
                )}
                {browser && (
                    <Pressable
                        accessibilityRole="checkbox"
                        accessibilityState={{ checked: remember }}
                        onPress={() => setRemember((value) => !value)}
                        style={{ flexDirection: 'row', alignItems: 'center', gap: 8, minHeight: 44, marginTop: 16 }}
                    >
                        <Ionicons
                            name={remember ? 'checkbox' : 'square-outline'}
                            size={21}
                            color={theme.colors.accent}
                        />
                        <Text style={{ color: theme.colors.text, flexShrink: 1 }}>
                            {typeof window !== 'undefined' && window.isSecureContext
                                ? chinese
                                    ? '在此浏览器保留登录 7 天'
                                    : 'Stay signed in for 7 days in this browser'
                                : chinese
                                  ? '在当前标签页保留登录，最长 7 天'
                                  : 'Stay signed in for up to 7 days in this tab'}
                        </Text>
                    </Pressable>
                )}
                <View style={{ flexGrow: 4, paddingTop: 30 }}>
                    <RoundButton
                        title={t('navigation.restoreWithSecretKey')}
                        display="inverted"
                        onPress={() => {
                            router.push('/restore/manual');
                        }}
                    />
                </View>
            </View>
        </ScrollView>
    );
}
