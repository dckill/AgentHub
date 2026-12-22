import { describe, expect, it } from 'vitest';
import { validateUploadCapability, attachmentBudgetAllows } from './attachmentUploads';

describe('attachment upload capability and budget', () => {
    const record = { nonceHash: 'a', purpose: 'attachment-upload', status: 'reserved', expiresAt: new Date(2000), declaredBytes: 4 };
    it('rejects a download capability, expired reservation and replay', () => {
        expect(validateUploadCapability(record, 'a', 1000)).toBe(true);
        expect(validateUploadCapability({ ...record, purpose: 'download' }, 'a', 1000)).toBe(false);
        expect(validateUploadCapability(record, 'a', 2000)).toBe(false);
        expect(validateUploadCapability({ ...record, status: 'committed' }, 'a', 1000)).toBe(false);
        expect(validateUploadCapability(record, 'b', 1000)).toBe(false);
    });
    it('counts reserved and committed bytes, rejects unknown history and overflow', () => {
        expect(attachmentBudgetAllows(false, 0, 0, 1, 100, 10)).toBe(false);
        expect(attachmentBudgetAllows(true, 96, 9, 4, 100, 10)).toBe(true);
        expect(attachmentBudgetAllows(true, 96, 9, 5, 100, 10)).toBe(false);
        expect(attachmentBudgetAllows(true, 0, 10, 1, 100, 10)).toBe(false);
        expect(attachmentBudgetAllows(true, Number.MAX_SAFE_INTEGER, 0, 1, 100, 10)).toBe(false);
    });
});
