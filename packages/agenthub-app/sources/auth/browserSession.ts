import { decryptDataKeyBundle, encryptDataKeyBundle, DATA_KEY_NONCE_BYTES } from '@artsum/agenthub-wire';
import { decodeBase64, encodeBase64 } from '@/encryption/base64';
import type { AuthCredentials } from './tokenStorage';

const SESSION = 'agenthub.browser.session.v1';
const TAB_KEY = 'agenthub.tab.key.v1';
const lifetime = 7 * 24 * 60 * 60 * 1000;
let stopWatching: (() => void) | undefined;

type Payload = AuthCredentials & { server: string; expires: number };

// Secure origins keep a non-exportable Web Crypto key in IndexedDB. On HTTP the
// wrapping key only lives in this tab, separate from the encrypted record.
async function browserKey(action: 'create' | 'load' | 'remove'): Promise<CryptoKey | undefined> {
    const key =
        action === 'create'
            ? await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
            : undefined;
    return new Promise((resolve, reject) => {
        const request = indexedDB.open('agenthub-browser-session', 1);
        request.onupgradeneeded = () => request.result.createObjectStore('keys');
        request.onerror = request.onblocked = () => reject(new Error('Browser storage unavailable'));
        request.onsuccess = () => {
            const db = request.result;
            try {
                const tx = db.transaction('keys', action === 'load' ? 'readonly' : 'readwrite');
                const store = tx.objectStore('keys');
                const read = action === 'load' ? store.get(SESSION) : undefined;
                if (key) store.put(key, SESSION);
                if (action === 'remove') store.delete(SESSION);
                tx.oncomplete = () => resolve(read?.result ?? key);
                tx.onabort = () => reject(tx.error);
            } catch (error) {
                reject(error);
            } finally {
                db.close();
            }
        };
    });
}

function watch(record: string, expires: number) {
    stopWatching?.();
    const check = () => {
        if (Date.now() >= expires || window.localStorage.getItem(SESSION) !== record) {
            stopWatching?.();
            window.location.reload();
        }
    };
    const timer = window.setTimeout(check, Math.max(0, expires - Date.now()));
    window.addEventListener('storage', check);
    window.addEventListener('pageshow', check);
    document.addEventListener('visibilitychange', check);
    stopWatching = () => {
        window.clearTimeout(timer);
        window.removeEventListener('storage', check);
        window.removeEventListener('pageshow', check);
        document.removeEventListener('visibilitychange', check);
        stopWatching = undefined;
    };
}

export async function forgetBrowserSession() {
    stopWatching?.();
    if (typeof window === 'undefined' || !window.location) return;
    window.localStorage.removeItem(SESSION);
    window.sessionStorage.removeItem(TAB_KEY);
    if (window.isSecureContext) await browserKey('remove');
}

export async function rememberBrowserSession(credentials: AuthCredentials, server: string) {
    const expires = Date.now() + lifetime;
    const data = new TextEncoder().encode(JSON.stringify({ ...credentials, server, expires }));
    const iv = crypto.getRandomValues(new Uint8Array(DATA_KEY_NONCE_BYTES));
    let record: string;
    if (window.isSecureContext) {
        const key = await browserKey('create');
        if (!key) throw new Error('Browser key unavailable');
        const encrypted = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, data);
        record = encodeBase64(iv) + '.' + encodeBase64(new Uint8Array(encrypted));
    } else {
        const key = crypto.getRandomValues(new Uint8Array(32));
        record = encodeBase64(encryptDataKeyBundle(data, key, iv));
        window.sessionStorage.setItem(TAB_KEY, encodeBase64(key));
    }
    window.localStorage.setItem(SESSION, record);
    watch(record, expires);
}

export async function restoreBrowserSession(server: string): Promise<AuthCredentials | null> {
    const record = window.localStorage.getItem(SESSION);
    if (!record) return null;
    let data: Uint8Array | null;
    if (window.isSecureContext) {
        const key = await browserKey('load');
        if (!key) return null;
        const [iv, ciphertext] = record.split('.');
        data = new Uint8Array(
            await crypto.subtle.decrypt(
                { name: 'AES-GCM', iv: new Uint8Array(decodeBase64(iv)) },
                key,
                new Uint8Array(decodeBase64(ciphertext)),
            ),
        );
    } else {
        const key = window.sessionStorage.getItem(TAB_KEY);
        if (!key) return null;
        data = decryptDataKeyBundle(decodeBase64(record), decodeBase64(key));
    }
    if (!data || window.localStorage.getItem(SESSION) !== record) return null;
    const payload: Payload = JSON.parse(new TextDecoder().decode(data));
    if (!Number.isFinite(payload.expires) || payload.expires <= Date.now() || payload.server !== server) {
        await forgetBrowserSession();
        return null;
    }
    if (typeof payload.secret !== 'string' || !payload.secret || typeof payload.token !== 'string' || !payload.token)
        return null;
    watch(record, payload.expires);
    return { token: payload.token, secret: payload.secret };
}
