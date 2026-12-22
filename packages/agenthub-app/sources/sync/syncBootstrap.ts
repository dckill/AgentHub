import { AppState } from 'react-native';
import { AuthCredentials, TokenStorage } from '@/auth/tokenStorage';
import { authGetToken } from '@/auth/authGetToken';
import { refreshCredentialsIfNeeded } from '@/auth/refreshCredentials';
import { decodeBase64 } from '@/encryption/base64';
import { initializeTracking } from '@/track';
import { AccountLifecycle } from './accountLifecycle';
import { apiSocket } from './apiSocket';
import { getOrCreateDeviceId } from './deviceIdentity';
import { Encryption } from './encryption/encryption';
import { RecoverableInitializationGate } from './initializationGate';
import { getServerUrl } from './serverConfig';
import { storage } from './storage';
import { runSyncInitializationApplication } from './syncInitializationApplication';

export function createSyncBootstrap(sync: {
    create(credentials: AuthCredentials, encryption: Encryption): Promise<void>;
    restore(credentials: AuthCredentials, encryption: Encryption): Promise<void>;
    shutdown(): Promise<void>;
}) {
    let accountGeneration = 0;
    const initializationLifecycle = new AccountLifecycle();
    const initializationGate = new RecoverableInitializationGate();

    function runSyncInitialization(credentials: AuthCredentials, restore: boolean): Promise<void> {
        const initializationGeneration = initializationLifecycle.begin();
        return syncInit(credentials, restore, initializationGeneration).finally(() => {
            if (initializationLifecycle.isCurrent(initializationGeneration)) {
                initializationLifecycle.end();
            }
        });
    }

    async function syncCreate(credentials: AuthCredentials) {
        await initializationGate.run(
            () => runSyncInitialization(credentials, false),
            () => sync.shutdown(),
        );
    }

    async function syncRestore(credentials: AuthCredentials) {
        await initializationGate.run(
            () => runSyncInitialization(credentials, true),
            () => sync.shutdown(),
        );
    }

    async function syncShutdown(): Promise<void> {
        accountGeneration++;
        initializationLifecycle.end();
        await initializationGate.reset(() => sync.shutdown());
    }

    async function syncInit(credentials: AuthCredentials, restore: boolean, initializationGeneration: number) {
        const generation = ++accountGeneration;
        let tokenRenewal: Promise<string> | null = null;
        const resolveToken = () => {
            tokenRenewal ??= refreshCredentialsIfNeeded(credentials, {
                isCurrent: () => generation === accountGeneration,
                getToken: authGetToken,
                save: TokenStorage.setCredentials,
            })
                .then((renewed) => {
                    if (generation !== accountGeneration) throw new Error('Account changed during renewal');
                    credentials.token = renewed.token;
                    return renewed.token;
                })
                .finally(() => {
                    tokenRenewal = null;
                });
            return tokenRenewal;
        };

        await runSyncInitializationApplication({
            credentials,
            restore,
            endpoint: getServerUrl(),
            deviceId: getOrCreateDeviceId(),
            appState: AppState.currentState,
            resolveToken,
            decodeSecret: (secret) => decodeBase64(secret, 'base64url'),
            createEncryption: (secretKey) =>
                initializationLifecycle.runRequest(initializationGeneration, () => Encryption.create(secretKey)),
            assertCurrent: () => initializationLifecycle.assertCurrent(initializationGeneration),
            initializeTracking,
            initializeSocket: (options, encryption) => apiSocket.initialize(options, encryption),
            onSocketStatusChange: (listener) => apiSocket.onStatusChange(listener),
            setSocketStatus: (status) => storage.getState().setSocketStatus(status),
            createAccount: (accountCredentials, encryption) => sync.create(accountCredentials, encryption),
            restoreAccount: (accountCredentials, encryption) => sync.restore(accountCredentials, encryption),
        });
    }
    return { syncCreate, syncRestore, syncShutdown, syncResetAccount: syncShutdown };
}
