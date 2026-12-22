import { v4 } from 'uuid';

// Expo Crypto calls crypto.randomUUID directly. LAN HTTP pages can provide
// getRandomValues without exposing the secure-context-only randomUUID API.
const browserCrypto = globalThis.crypto;
if (typeof browserCrypto?.getRandomValues === 'function' && typeof browserCrypto.randomUUID !== 'function') {
    Object.defineProperty(browserCrypto, 'randomUUID', {
        configurable: true,
        writable: true,
        value: () => v4({ random: browserCrypto.getRandomValues(new Uint8Array(16)) }),
    });
}
