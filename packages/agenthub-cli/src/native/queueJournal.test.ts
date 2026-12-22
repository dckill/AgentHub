import { expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueueJournal } from './queueJournal';

it('survives lost responses, changed parameters, session switches and auto-consumption', () => {
    const dir = mkdtempSync(join(tmpdir(), 'agenthub-queue-'));
    try {
        const open = () => new QueueJournal('thread', dir);
        const text = 'private input';
        expect(open().begin('message', text)).toBe(true);
        expect(readFileSync(join(dir, readdirSync(dir)[0]), 'utf8')).not.toContain(text);
        expect(() => open().begin('message', text)).toThrow('unconfirmed');
        expect(() => open().begin('message', 'changed')).toThrow('changed');
        open().observe([{ messageId: 'message', text: 'wrong', editable: true }]);
        expect(() => open().begin('message', text)).toThrow('unconfirmed');
        open().observe([{ messageId: 'message', text, editable: true }]);
        expect(open().begin('message', text)).toBe(false);
        expect(open().consume('message')).toBe(true);
        expect(open().consume('message')).toBe(false);
        expect(new QueueJournal('other', dir).begin('message', text)).toBe(true);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
