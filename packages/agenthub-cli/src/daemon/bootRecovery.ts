import { join } from 'node:path';
import { readFile, unlink } from 'node:fs/promises';
import { atomicWritePrivateJson } from '@/utils/atomicPrivateJson';
import { readBundleTreeFingerprint, restoreBundleBackup } from './bundleSafety';

const marker = (home: string) => join(home, 'daemon.boot.pending.json');
const backup = (home: string) => join(home, 'daemon.bundle.previous');
const digest = async (dir: string) => (await readBundleTreeFingerprint(dir)).sha256;

/** Called while the old daemon still holds its lock. No paths are taken from disk metadata. */
export async function armBootRecovery(home: string, dist: string, previous: string) {
    if ((await digest(backup(home))) !== previous) throw new Error('Previous bundle changed');
    const candidate = await digest(dist);
    if (candidate === previous) return;
    atomicWritePrivateJson(marker(home), { candidate, previous, attempts: 0, createdAt: Date.now() });
}

/** Only supervised restarts count. Authentication and remote connectivity are not boot failures. */
export async function beginBootRecovery(home: string, dist: string) {
    const path = marker(home);
    const confirm = async () => {
        await unlink(path).catch(() => {});
    };
    const idle = { restored: false, confirm: async () => {} };
    let record;
    try {
        record = JSON.parse(await readFile(path, 'utf8'));
    } catch {
        return idle;
    }
    const age = Date.now() - record?.createdAt;
    if (
        !Number.isFinite(age) ||
        age < 0 ||
        age > 30 * 60_000 ||
        ![0, 1, 2].includes(record?.attempts) ||
        record.candidate !== (await digest(dist)) ||
        record.previous !== (await digest(backup(home)).catch(() => null)) ||
        !record.previous
    ) {
        await confirm();
        return idle;
    }
    if (record.attempts < 2) {
        atomicWritePrivateJson(path, { ...record, attempts: record.attempts + 1 });
        return { restored: false, confirm };
    }
    await restoreBundleBackup(backup(home), dist);
    await confirm();
    return { restored: true, confirm };
}
