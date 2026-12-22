import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { RpcRejected } from '../api/rpc/RpcRejected';
import { atomicWritePrivateJson } from '../utils/atomicPrivateJson';

const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const record = z.object({ hash, status: z.enum(['unknown', 'accepted', 'rejected', 'consumed']) });
type Entry = z.infer<typeof record>;

// Write uncertainty before handing control to the provider. Absence from
// queue/list alone cannot tell us whether an automatic turn consumed it.
export class QueueJournal {
    private entries = new Map<string, Entry>();
    private file?: string;
    constructor(scope?: string, directory?: string) {
        if (!directory || !scope) return;
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        this.file = join(directory, digest(scope) + '.json');
        try {
            const saved = JSON.parse(readFileSync(this.file, 'utf8'));
            this.entries = new Map(
                z
                    .array(z.tuple([hash, record]))
                    .max(1024)
                    .parse(saved),
            );
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
    }

    private save() {
        if (this.file) atomicWritePrivateJson(this.file, [...this.entries]);
    }

    begin(id: string, text: string) {
        const key = digest(id);
        const entry = this.entries.get(key);
        if (entry) {
            if (entry.hash !== digest(text)) throw new RpcRejected('Queue intent content changed');
            if (entry.status === 'rejected') throw new RpcRejected('Queue intent rejected');
            if (entry.status === 'unknown') throw new Error('Queue acceptance unconfirmed');
            return false;
        }
        if (this.entries.size >= 1024) {
            const evict = [...this.entries].find(([, e]) => e.status === 'consumed' || e.status === 'rejected');
            if (!evict) throw new RpcRejected('Queue reconciliation required');
            this.entries.delete(evict[0]);
        }
        this.entries.set(key, { hash: digest(text), status: 'unknown' });
        this.save();
        return true;
    }

    settle(id: string, status: Entry['status']) {
        const entry = this.entries.get(digest(id));
        if (entry?.status !== 'unknown') return;
        entry.status = status;
        this.save();
    }

    observe(rows: { messageId: string; text: string; editable: boolean }[]) {
        let changed = false;
        for (const row of rows) {
            const entry = this.entries.get(digest(row.messageId));
            if (entry?.status === 'unknown' && row.editable && entry.hash === digest(row.text)) {
                entry.status = 'accepted';
                changed = true;
            }
        }
        if (changed) this.save();
    }

    consume(id: string) {
        const entry = this.entries.get(digest(id));
        if (!entry) return undefined;
        if (entry.status === 'consumed' || entry.status === 'rejected') return false;
        entry.status = 'consumed';
        this.save();
        return true;
    }
}
