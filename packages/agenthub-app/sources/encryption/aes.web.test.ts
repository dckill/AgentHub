import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { decryptAESGCMString, encryptAESGCMString } from './aes.web';

describe('Web AES-GCM on LAN HTTP', () => {
    const key = randomBytes(32);
    const key64 = key.toString('base64');
    const text = '  {"host":"工作站","path":"/测试/项目"}\n';

    afterEach(() => vi.unstubAllGlobals());

    it('reads nonce + ciphertext + tag and rejects damaged metadata', async () => {
        const nonce = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', key, nonce);
        const raw = Buffer.concat([nonce, cipher.update(text), cipher.final(), cipher.getAuthTag()]);
        vi.stubGlobal('crypto', {});
        expect(await decryptAESGCMString(raw.toString('base64'), key64)).toBe(text);
        raw[raw.length - 1] ^= 1;
        expect(await decryptAESGCMString(raw.toString('base64'), key64)).toBeNull();
        expect(await decryptAESGCMString('AA==', key64)).toBeNull();
        expect(await decryptAESGCMString('!', key64)).toBeNull();
    });

    it('writes interoperable ciphertext with fresh nonces without subtle', async () => {
        vi.stubGlobal('crypto', { getRandomValues: crypto.getRandomValues.bind(crypto) });
        const raw = Buffer.from(await encryptAESGCMString(text, key64), 'base64');
        const next = Buffer.from(await encryptAESGCMString(text, key64), 'base64');
        expect(raw.subarray(0, 12)).not.toEqual(next.subarray(0, 12));
        const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
        decipher.setAuthTag(raw.subarray(-16));
        expect(Buffer.concat([decipher.update(raw.subarray(12, -16)), decipher.final()]).toString()).toBe(text);
    });
});
