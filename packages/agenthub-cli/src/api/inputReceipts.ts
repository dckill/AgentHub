import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { DeliveryReceiptSchema, type DeliveryReceipt } from '@artsum/agenthub-wire';
import { atomicWritePrivateJson } from '../utils/atomicPrivateJson';
import { decodeBase64, decrypt, encodeBase64, encrypt } from './encryption';

const entries = z.array(DeliveryReceiptSchema).max(128);

// Only references and decisions. Never store a prompt or attachment for
// blind replay. A previous runner's pending submission needs reconciliation.
export class InputReceipts {
    private records = new Map<string, DeliveryReceipt['status']>();
    private file: string;
    constructor(
        directory: string,
        sid: string,
        private key: Uint8Array,
        private variant: 'legacy' | 'dataKey',
    ) {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        this.file = join(directory, createHash('sha256').update(sid).digest('hex') + '.json');
        try {
            const encrypted = JSON.parse(readFileSync(this.file, 'utf8'));
            const saved = entries.parse(decrypt(key, variant, decodeBase64(encrypted)));
            for (const { id, status } of saved) this.records.set(id, status === 'queued' ? 'unconfirmed' : status);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
    }

    reserve(id: string) {
        if (this.records.has(id)) return false;
        this.record({ id, status: 'queued' });
        return true;
    }

    record(receipt: DeliveryReceipt) {
        const { id, status } = DeliveryReceiptSchema.parse(receipt);
        const previous = this.records.get(id);
        if (previous === status || (previous && previous !== 'queued' && previous !== 'unconfirmed')) return;
        const next = new Map(this.records);
        next.delete(id);
        next.set(id, status);
        if (next.size > 128) {
            const done = [...next].find(([, s]) => s !== 'queued' && s !== 'unconfirmed');
            next.delete(done?.[0] ?? next.keys().next().value!);
        }
        const list = Array.from(next, ([id, status]) => ({ id, status }));
        atomicWritePrivateJson(this.file, encodeBase64(encrypt(this.key, this.variant, list)));
        this.records = next;
    }

    recent() {
        return Array.from(this.records, ([id, status]) => ({ id, status }))
            .slice(-12)
            .reverse();
    }
}
