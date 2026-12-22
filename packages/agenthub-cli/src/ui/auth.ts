import { decodeBase64, encodeBase64, encodeBase64Url } from "@/api/encryption";
import { configuration } from "@/configuration";
import { randomBytes } from "node:crypto";
import tweetnacl from 'tweetnacl';
import axios from 'axios';
import { displayQRCode } from "./qrcode";
import { delay } from "@/utils/time";
import { readCredentials, updateSettings, Credentials, writeCredentials } from "@/persistence";
import { inspectTokenLifetime } from '@/auth/tokenLifecycle';
import { renewCredentialsIfNeeded } from '@/auth/credentialRenewal';
import { randomUUID } from "node:crypto";
import { logger } from "./logger";

export function createDataKeyCredentials(
    publicKey: Uint8Array,
    machineKey: Uint8Array,
    token: string,
    refreshToken?: string,
): Credentials {
    return {
        encryption: { type: 'dataKey', publicKey, machineKey },
        token,
        refreshToken,
    };
}

export function resolveDataKeyMachineKey(
    existingCredentials: Credentials | null,
    publicKey: Uint8Array,
    createMachineKey: () => Uint8Array = () => new Uint8Array(randomBytes(32)),
): Uint8Array {
    if (
        existingCredentials?.encryption.type === 'dataKey'
        && existingCredentials.encryption.publicKey.length === publicKey.length
        && existingCredentials.encryption.publicKey.every((value, index) => value === publicKey[index])
    ) {
        return existingCredentials.encryption.machineKey;
    }
    return createMachineKey();
}

export function resolveMachineId(
    existingMachineId: string | undefined,
    createMachineId: () => string = randomUUID,
): string {
    return existingMachineId ?? createMachineId();
}

export async function doAuth(existingCredentials: Credentials | null = null): Promise<Credentials | null> {
    console.clear();

    // Generating ephemeral key
    const secret = new Uint8Array(randomBytes(32));
    const keypair = tweetnacl.box.keyPair.fromSecretKey(secret);
    const pollingSecret = encodeBase64(new Uint8Array(randomBytes(32)));

    // Create a new authentication request
    try {
        if (process.env.DEBUG) {
            console.log(`[AUTH DEBUG] Sending auth request to: ${configuration.serverUrl}/v1/auth/request`);
            console.log(`[AUTH DEBUG] Public key: ${encodeBase64(keypair.publicKey).substring(0, 20)}...`);
        }
        await axios.post(`${configuration.serverUrl}/v1/auth/request`, {
            publicKey: encodeBase64(keypair.publicKey),
            pollingSecret,
            supportsV2: true
        }, {
            headers: {
                'X-AgentHub-Client': `cli/${configuration.currentCliVersion}`
            }
        });
        if (process.env.DEBUG) {
            console.log(`[AUTH DEBUG] Auth request sent successfully`);
        }
    } catch (error) {
        if (process.env.DEBUG) {
            console.log(`[AUTH DEBUG] Failed to send auth request:`, error);
        }
        console.log('Failed to create authentication request, please try again later.');
        return null;
    }

    // Mobile authentication flow
    return await doMobileAuth(keypair, pollingSecret, existingCredentials);
}

/**
 * Handle mobile authentication flow
 */
async function doMobileAuth(
    keypair: tweetnacl.BoxKeyPair,
    pollingSecret: string,
    existingCredentials: Credentials | null,
): Promise<Credentials | null> {
    console.clear();
    console.log('\nMobile Authentication\n');
    console.log('Scan this QR code with your AgentHub mobile app:\n');

    const authUrl = 'agenthub://terminal?' + encodeBase64Url(keypair.publicKey);
    displayQRCode(authUrl);

    console.log('\nOr manually enter this URL:');
    console.log(authUrl);
    console.log('');

    return await waitForAuthentication(keypair, pollingSecret, existingCredentials);
}

/**
 * Wait for authentication to complete and return credentials
 */
async function waitForAuthentication(
    keypair: tweetnacl.BoxKeyPair,
    pollingSecret: string,
    existingCredentials: Credentials | null,
): Promise<Credentials | null> {
    process.stdout.write('Waiting for authentication');
    let dots = 0;
    let cancelled = false;

    // Handle Ctrl-C during waiting
    const handleInterrupt = () => {
        cancelled = true;
        console.log('\n\nAuthentication cancelled.');
        process.exit(0);
    };

    process.on('SIGINT', handleInterrupt);

    try {
        while (!cancelled) {
            try {
                const response = await axios.post(`${configuration.serverUrl}/v1/auth/request`, {
                    publicKey: encodeBase64(keypair.publicKey),
                    pollingSecret,
                    supportsV2: true
                }, {
                    headers: {
                        'X-AgentHub-Client': `cli/${configuration.currentCliVersion}`
                    }
                });
                if (response.data.state === 'authorized') {
                    let token = response.data.token as string;
                    const refreshToken = response.data.refreshToken as string | undefined;
                    let r = decodeBase64(response.data.response);
                    let decrypted = decryptWithEphemeralKey(r, keypair.secretKey);
                    if (decrypted) {
                        if (decrypted.length === 32) {
                            const credentials: Credentials = {
                                encryption: { type: 'legacy', secret: decrypted },
                                token,
                                refreshToken,
                            };
                            await writeCredentials(credentials);
                            console.log('\n\n✓ Authentication successful\n');
                            return credentials;
                        } else {
                            if (decrypted[0] === 0) {
                                const credentials = createDataKeyCredentials(
                                    decrypted.slice(1, 33),
                                    resolveDataKeyMachineKey(existingCredentials, decrypted.slice(1, 33)),
                                    token,
                                    refreshToken,
                                );
                                await writeCredentials(credentials);
                                console.log('\n\n✓ Authentication successful\n');
                                return credentials;
                            } else {
                                console.log('\n\nFailed to decrypt response. Please try again.');
                                return null;
                            }
                        }
                    } else {
                        console.log('\n\nFailed to decrypt response. Please try again.');
                        return null;
                    }
                }
            } catch (error) {
                console.log('\n\nFailed to check authentication status. Please try again.');
                return null;
            }

            // Animate waiting dots
            process.stdout.write('\rWaiting for authentication' + '.'.repeat((dots % 3) + 1) + '   ');
            dots++;

            await delay(1000);
        }
    } finally {
        process.off('SIGINT', handleInterrupt);
    }

    return null;
}

export function decryptWithEphemeralKey(encryptedBundle: Uint8Array, recipientSecretKey: Uint8Array): Uint8Array | null {
    // Extract components from bundle: ephemeral public key (32 bytes) + nonce (24 bytes) + encrypted data
    const ephemeralPublicKey = encryptedBundle.slice(0, 32);
    const nonce = encryptedBundle.slice(32, 32 + tweetnacl.box.nonceLength);
    const encrypted = encryptedBundle.slice(32 + tweetnacl.box.nonceLength);

    const decrypted = tweetnacl.box.open(encrypted, nonce, ephemeralPublicKey, recipientSecretKey);
    if (!decrypted) {
        return null;
    }

    return decrypted;
}


export class TerminalLoginRequiredError extends Error {
    constructor() {
        super('AgentHub credentials missing or expired. Run `agenthub auth login` to renew them.');
    }
}

/**
 * Ensure authentication and machine setup
 * This replaces the onboarding flow and ensures everything is ready
 */
export async function authAndSetupMachineIfNeeded(options: { allowInteractiveReauthentication?: boolean } = {}): Promise<{
    credentials: Credentials;
    machineId: string;
}> {
    logger.debug('[AUTH] Starting auth and machine setup...');

    // Step 1: Handle authentication
    let credentials = await readCredentials();
    if (credentials) {
        try {
            credentials = await renewCredentialsIfNeeded(credentials);
        } catch (error) {
            // A rejected refresh must not block the expired-token branch below.
            // Retain the original encryption context until the user approves pairing.
            if (!axios.isAxiosError(error) || error.response?.status !== 401 ||
                inspectTokenLifetime(credentials.token).status !== 'expired') {
                throw error;
            }
        }
    }
    const tokenLifetime = credentials ? inspectTokenLifetime(credentials.token) : null;
    if (!credentials || tokenLifetime?.status === 'expired') {
        if (options.allowInteractiveReauthentication === false || (credentials && !options.allowInteractiveReauthentication)) {
            throw new TerminalLoginRequiredError();
        }
        logger.debug('[AUTH] No credentials found, starting authentication flow...');
        const authResult = await doAuth(credentials);
        if (!authResult) {
            throw new Error('Authentication failed or was cancelled');
        }
        credentials = authResult;
    } else {
        logger.debug('[AUTH] Using existing credentials');
    }

    // Make sure we have a machine ID
    // Server machine entity will be created either by the daemon or by the CLI
    const settings = await updateSettings(async s => {
        return {
            ...s,
            machineId: resolveMachineId(s.machineId),
        };
    });

    logger.debug(`[AUTH] Machine ID: ${settings.machineId}`);

    return { credentials, machineId: settings.machineId! };
}
