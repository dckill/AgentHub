import { DATA_KEY_NONCE_BYTES, decryptDataKeyBundle, encryptDataKeyBundle } from '@artsum/agenthub-wire';
import { unwrapDataKeyBundle, wrapDataKeyBundle } from '../sync/encryption/dataKeyBundle';
import { decodeBase64, encodeBase64 } from './base64';

// LAN HTTP origins expose getRandomValues but lack the subtle API used by rn-encryption.
// AES256Encryption owns the wire version byte, so this adapter returns nonce + ciphertext + tag.
export async function encryptAESGCM(data: Uint8Array, key64: string): Promise<Uint8Array> {
    const nonce = globalThis.crypto.getRandomValues(new Uint8Array(DATA_KEY_NONCE_BYTES));
    const raw = unwrapDataKeyBundle(encryptDataKeyBundle(data, decodeBase64(key64), nonce));
    if (!raw) throw new Error('Invalid AES-GCM bundle');
    return raw;
}

export async function decryptAESGCM(data: Uint8Array, key64: string): Promise<Uint8Array | null> {
    try {
        return decryptDataKeyBundle(wrapDataKeyBundle(data), decodeBase64(key64));
    } catch {
        return null;
    }
}

export async function encryptAESGCMString(data: string, key64: string): Promise<string> {
    return encodeBase64(await encryptAESGCM(new TextEncoder().encode(data), key64));
}

export async function decryptAESGCMString(data: string, key64: string): Promise<string | null> {
    try {
        const plaintext = await decryptAESGCM(decodeBase64(data), key64);
        return plaintext && new TextDecoder().decode(plaintext);
    } catch {
        return null;
    }
}
