import { expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InputReceipts } from './inputReceipts';

it.each(['legacy', 'dataKey'] as const)('does not replay an uncertain submission after restart (%s)', (variant) => {
    const dir = mkdtempSync(join(tmpdir(), 'input-receipts-'));
    const open = () => new InputReceipts(dir, 'sid', new Uint8Array(32).fill(8), variant);
    try {
        const journal = open();
        expect(journal.reserve('private-input-id')).toBe(true);
        expect(journal.reserve('private-input-id')).toBe(false);
        expect(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8')).not.toContain('private-input-id');
        const resumed = open();
        expect(resumed.reserve('private-input-id')).toBe(false);
        expect(resumed.recent()[0].status).toBe('unconfirmed');
        resumed.record({ id: 'private-input-id', status: 'received' });
        resumed.record({ id: 'private-input-id', status: 'unconfirmed' });
        expect(open().recent()[0].status).toBe('received');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
