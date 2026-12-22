import {
    chmodSync, closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync,
    openSync, readFileSync, readdirSync, rmSync, writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { RPC_CLOCK_SKEW_MS, RPC_MAX_VALIDITY_MS } from '@artsum/agenthub-wire';

const STORE_VERSION = 1;
const BUCKET_MS = 10 * 60_000;
const RESULT_RETENTION_MS = 10 * 60_000;
const MAX_CLAIMS_PER_BUCKET = 2_048;

type ClaimRecord = { version: 1; requestHash: string; signature: string; issuedAt: number };
type ResultRecord = { version: 1; requestHash: string; signature: string; encryptedResult: string };

export type ReplayClaimResult =
    | { state: 'claimed' }
    | { state: 'completed'; encryptedResult: string }
    | { state: 'conflict' }
    | { state: 'unknown'; reason: string }
    | { state: 'capacity' };

const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

function ensurePrivateDirectory(path: string): void {
    if (existsSync(path)) {
        const before = lstatSync(path);
        if (before.isSymbolicLink() || !before.isDirectory()) throw new Error(`Unsafe RPC replay directory: ${path}`);
    } else {
        mkdirSync(path, { recursive: true, mode: 0o700 });
    }
    chmodSync(path, 0o700);
    const after = lstatSync(path);
    if (after.isSymbolicLink() || !after.isDirectory() || (process.platform !== 'win32' && (after.mode & 0o077) !== 0)) {
        throw new Error(`RPC replay directory is not private: ${path}`);
    }
}

function fsyncDirectory(path: string): void {
    if (process.platform === 'win32') return;
    const fd = openSync(path, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
}

function writeExclusiveDurable(path: string, directory: string, value: unknown): void {
    const fd = openSync(path, 'wx', 0o600);
    try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
    fsyncDirectory(directory);
}

function parseClaim(value: string): ClaimRecord | null {
    try {
        const record = JSON.parse(value) as Partial<ClaimRecord>;
        return record.version === STORE_VERSION
            && typeof record.requestHash === 'string'
            && typeof record.signature === 'string'
            && typeof record.issuedAt === 'number' ? record as ClaimRecord : null;
    } catch { return null; }
}

function parseResult(value: string): ResultRecord | null {
    try {
        const record = JSON.parse(value) as Partial<ResultRecord>;
        return record.version === STORE_VERSION
            && typeof record.requestHash === 'string'
            && typeof record.signature === 'string'
            && typeof record.encryptedResult === 'string' ? record as ResultRecord : null;
    } catch { return null; }
}

function readPrivateRegularFile(path: string): string {
    const noFollow = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW;
    const descriptor = openSync(path, constants.O_RDONLY | noFollow);
    try {
        const stat = fstatSync(descriptor);
        if (!stat.isFile() || stat.nlink !== 1 || (process.platform !== 'win32' && (stat.mode & 0o077) !== 0)) {
            throw new Error(`Unsafe RPC replay record: ${path}`);
        }
        return readFileSync(descriptor, 'utf8');
    } finally {
        closeSync(descriptor);
    }
}

/** Append-only claims: no stale lock or per-file replacement is used. */
export class RpcReplayStore {
    private readonly directory: string;

    constructor(root: string, scope: string, encryptionKey: Uint8Array, private readonly retentionMs = RESULT_RETENTION_MS) {
        ensurePrivateDirectory(root);
        fsyncDirectory(dirname(root));
        this.directory = join(root, sha256(`${scope}:${sha256(encryptionKey).slice(0, 32)}`));
        ensurePrivateDirectory(this.directory);
        fsyncDirectory(root);
    }

    // Business operations can outlive their transport envelope. Look in
    // retained buckets before claiming the new transport request's bucket.
    claimOperation(id: string, signature: string, now = Date.now()): ReplayClaimResult {
        this.cleanupExpiredBuckets(now);
        const hash = sha256(id);
        for (const name of readdirSync(this.directory)) {
            if (!/^\d+$/.test(name)) continue;
            const bucket = join(this.directory, name);
            const claim = join(bucket, hash + '.claim');
            if (existsSync(claim)) return this.readExisting(claim, join(bucket, hash + '.result'), hash, sha256(signature));
        }
        return this.claim(id, signature, now, now);
    }

    claim(requestId: string, signature: string, issuedAt: number, now = Date.now()): ReplayClaimResult {
        this.cleanupExpiredBuckets(now);
        const bucket = this.bucketDirectory(issuedAt);
        ensurePrivateDirectory(bucket);
        // Always sync the parent. Another process may have observed the mkdir
        // before the creator made the directory entry durable.
        fsyncDirectory(this.directory);
        const requestHash = sha256(requestId);
        const signatureHash = sha256(signature);
        const claimPath = join(bucket, `${requestHash}.claim`);
        const resultPath = join(bucket, `${requestHash}.result`);
        if (existsSync(claimPath)) return this.readExisting(claimPath, resultPath, requestHash, signatureHash);
        if (readdirSync(bucket).filter((name) => name.endsWith('.claim')).length >= MAX_CLAIMS_PER_BUCKET) {
            return { state: 'capacity' };
        }
        try {
            writeExclusiveDurable(claimPath, bucket, {
                version: STORE_VERSION, requestHash, signature: signatureHash, issuedAt,
            } satisfies ClaimRecord);
            return { state: 'claimed' };
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
                return this.readExisting(claimPath, resultPath, requestHash, signatureHash);
            }
            return { state: 'unknown', reason: 'Unable to persist replay claim before execution' };
        }
    }

    complete(requestId: string, signature: string, issuedAt: number, encryptedResult: string): boolean {
        const bucket = this.bucketDirectory(issuedAt);
        if (!existsSync(bucket)) return false;
        const requestHash = sha256(requestId);
        const signatureHash = sha256(signature);
        const claimPath = join(bucket, `${requestHash}.claim`);
        const resultPath = join(bucket, `${requestHash}.result`);
        let claim: ClaimRecord | null = null;
        try { claim = parseClaim(readPrivateRegularFile(claimPath)); } catch { /* unknown */ }
        if (!claim || claim.requestHash !== requestHash || claim.signature !== signatureHash) return false;
        if (existsSync(resultPath)) {
            let existing: ResultRecord | null = null;
            try { existing = parseResult(readPrivateRegularFile(resultPath)); } catch { /* unknown */ }
            return !!existing && existing.signature === signatureHash && existing.encryptedResult === encryptedResult;
        }
        try {
            writeExclusiveDurable(resultPath, bucket, {
                version: STORE_VERSION, requestHash, signature: signatureHash, encryptedResult,
            } satisfies ResultRecord);
            return true;
        } catch { return false; }
    }

    private readExisting(claimPath: string, resultPath: string, requestHash: string, signature: string): ReplayClaimResult {
        let claim: ClaimRecord | null = null;
        try { claim = parseClaim(readPrivateRegularFile(claimPath)); } catch { /* unknown */ }
        if (!claim) return { state: 'unknown', reason: 'Replay claim is incomplete or corrupt' };
        if (claim.requestHash !== requestHash || claim.signature !== signature) return { state: 'conflict' };
        if (!existsSync(resultPath)) return { state: 'unknown', reason: 'Original RPC is running or ended without a durable result' };
        let result: ResultRecord | null = null;
        try { result = parseResult(readPrivateRegularFile(resultPath)); } catch { /* unknown */ }
        if (!result || result.requestHash !== requestHash || result.signature !== signature) {
            return { state: 'unknown', reason: 'Durable RPC result is incomplete or corrupt' };
        }
        return { state: 'completed', encryptedResult: result.encryptedResult };
    }

    private bucketDirectory(issuedAt: number): string {
        return join(this.directory, String(Math.floor(issuedAt / BUCKET_MS)));
    }

    private cleanupExpiredBuckets(now: number): void {
        const latestExpired = Math.floor((now - RPC_MAX_VALIDITY_MS - RPC_CLOCK_SKEW_MS - this.retentionMs) / BUCKET_MS) - 1;
        let changed = false;
        for (const name of readdirSync(this.directory)) {
            if (!/^\d+$/u.test(name) || Number(name) > latestExpired) continue;
            const path = join(this.directory, name);
            let entry;
            try { entry = lstatSync(path); } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
                throw error;
            }
            if (entry.isSymbolicLink() || !entry.isDirectory()) throw new Error('Unsafe RPC replay bucket entry');
            rmSync(path, { recursive: true, force: true });
            changed = true;
        }
        if (changed) fsyncDirectory(this.directory);
    }
}
