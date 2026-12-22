import { expect, it } from 'vitest';
import { encodeBase64, decodeBase64 } from './base64';

it('encodes attachment-sized byte views without losing padding or overflowing the stack', () => {
    const storage = new Uint8Array(600_005).fill(255);
    const bytes = storage.subarray(2, 600_003);
    for (const mode of ['base64', 'base64url'] as const) {
        const encoded = encodeBase64(bytes, mode);
        expect(encoded).toBe(Buffer.from(bytes).toString(mode));
        expect(Buffer.compare(decodeBase64(encoded, mode), bytes)).toBe(0);
    }
});
