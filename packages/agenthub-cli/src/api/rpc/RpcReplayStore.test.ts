import { afterEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import {
    chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
    rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { RpcReplayStore } from './RpcReplayStore';

const key = new Uint8Array(32).fill(31);
const scope = 'replay-store-test';
const requestId = '00000000-0000-4000-8000-000000000201';
const signature = '{"authenticated":"envelope"}';
const issuedAt = 600_001;
const roots: string[] = [];
const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

function tempRoot(): string {
    const root = mkdtempSync(join(tmpdir(), 'agenthub-rpc-replay-'));
    chmodSync(root, 0o700);
    roots.push(root);
    return root;
}

function scopeDirectory(root: string): string {
    return join(root, sha256(`${scope}:${sha256(key).slice(0, 32)}`));
}

function bucketDirectory(root: string, timestamp = issuedAt): string {
    return join(scopeDirectory(root), String(Math.floor(timestamp / 600_000)));
}

function claimPath(root: string, timestamp = issuedAt): string {
    return join(bucketDirectory(root, timestamp), `${sha256(requestId)}.claim`);
}

function resultPath(root: string, timestamp = issuedAt): string {
    return join(bucketDirectory(root, timestamp), `${sha256(requestId)}.result`);
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() >= deadline) throw new Error('Timed out waiting for replay worker');
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    }
}

function claimInChild(
    root: string,
    ready: string,
    start: string,
    options: { requestId?: string; signature?: string; issuedAt?: number; now?: number } = {},
): Promise<unknown> {
    const childRequestId = options.requestId ?? requestId;
    const childSignature = options.signature ?? signature;
    const childIssuedAt = options.issuedAt ?? issuedAt;
    const childNow = options.now ?? issuedAt + 1_000;
    const moduleUrl = pathToFileURL(resolve(__dirname, 'RpcReplayStore.ts')).href;
    const script = `
        import { writeFileSync, existsSync } from 'node:fs';
        import { RpcReplayStore } from ${JSON.stringify(moduleUrl)};
        const [root, ready, start] = process.argv.slice(1);
        writeFileSync(ready, 'ready');
        while (!existsSync(start)) await new Promise((resolve) => setTimeout(resolve, 5));
        const store = new RpcReplayStore(root, ${JSON.stringify(scope)}, new Uint8Array(32).fill(31));
        process.stdout.write(JSON.stringify(store.claim(
            ${JSON.stringify(childRequestId)},
            ${JSON.stringify(childSignature)},
            ${childIssuedAt},
            ${childNow},
        )));
    `;
    return new Promise((resolvePromise, reject) => {
        const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script, root, ready, start], {
            cwd: resolve(__dirname, '../../../../..'),
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (chunk) => { stdout += String(chunk); });
        child.stderr.on('data', (chunk) => { stderr += String(chunk); });
        child.once('error', reject);
        child.once('exit', (code) => {
            if (code !== 0) return reject(new Error(`Replay worker exited ${code}: ${stderr}`));
            try { resolvePromise(JSON.parse(stdout)); } catch (error) { reject(error); }
        });
    });
}

afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('RpcReplayStore', () => {
    it('allows only one durable claim across independent processes', async () => {
        const root = tempRoot();
        const start = join(root, 'start');
        const readyA = join(root, 'ready-a');
        const readyB = join(root, 'ready-b');
        const workers = [claimInChild(root, readyA, start), claimInChild(root, readyB, start)];
        await waitUntil(() => existsSync(readyA) && existsSync(readyB));
        writeFileSync(start, 'go');

        const results = await Promise.all(workers) as Array<{ state: string }>;
        expect(results.filter((result) => result.state === 'claimed')).toHaveLength(1);
        expect(results.filter((result) => result.state === 'unknown')).toHaveLength(1);
    }, 15_000);

    it('fails closed after a claimant exits before writing a result', async () => {
        const root = tempRoot();
        const ready = join(root, 'ready');
        const start = join(root, 'start');
        const childClaim = claimInChild(root, ready, start);
        await waitUntil(() => existsSync(ready));
        writeFileSync(start, 'go');
        await expect(childClaim).resolves.toEqual({ state: 'claimed' });

        const restarted = new RpcReplayStore(root, scope, key);
        expect(restarted.claim(requestId, signature, issuedAt, issuedAt + 2_000)).toEqual({
            state: 'unknown',
            reason: 'Original RPC is running or ended without a durable result',
        });
    }, 15_000);

    it('recovers a completed encrypted result after restart', () => {
        const root = tempRoot();
        const first = new RpcReplayStore(root, scope, key);
        expect(first.claim(requestId, signature, issuedAt, issuedAt + 1_000)).toEqual({ state: 'claimed' });
        expect(first.complete(requestId, signature, issuedAt, 'encrypted-result')).toBe(true);

        const restarted = new RpcReplayStore(root, scope, key);
        expect(restarted.claim(requestId, signature, issuedAt, issuedAt + 2_000)).toEqual({
            state: 'completed',
            encryptedResult: 'encrypted-result',
        });
    });

    it('persists only a fixed SHA-256 digest of the authenticated envelope signature', () => {
        const root = tempRoot();
        const store = new RpcReplayStore(root, scope, key);
        const sensitiveSignature = JSON.stringify({ token: 'top-secret-token', environmentVariables: { SECRET: 'value' } });
        expect(store.claim(requestId, sensitiveSignature, issuedAt, issuedAt + 1_000)).toEqual({ state: 'claimed' });

        const recordText = readFileSync(claimPath(root), 'utf8');
        const record = JSON.parse(recordText) as { signature: string };
        expect(recordText).not.toContain('top-secret-token');
        expect(recordText).not.toContain('environmentVariables');
        expect(record.signature).toBe(sha256(sensitiveSignature));
        expect(record.signature).toMatch(/^[a-f0-9]{64}$/u);
    });

    it('treats empty or partial claims and results as unknown', () => {
        const root = tempRoot();
        const store = new RpcReplayStore(root, scope, key);
        expect(store.claim(requestId, signature, issuedAt, issuedAt + 1_000)).toEqual({ state: 'claimed' });
        writeFileSync(claimPath(root), '{');
        expect(store.claim(requestId, signature, issuedAt, issuedAt + 2_000)).toMatchObject({ state: 'unknown' });

        writeFileSync(claimPath(root), JSON.stringify({
            version: 1,
            requestHash: sha256(requestId),
            signature: sha256(signature),
            issuedAt,
        }));
        writeFileSync(resultPath(root), '{');
        expect(store.claim(requestId, signature, issuedAt, issuedAt + 2_000)).toMatchObject({ state: 'unknown' });
    });

    it('refuses symlinked, hard-linked, or overly permissive replay records', () => {
        const root = tempRoot();
        const store = new RpcReplayStore(root, scope, key);
        expect(store.claim(requestId, signature, issuedAt, issuedAt + 1_000)).toEqual({ state: 'claimed' });
        const originalClaim = claimPath(root);
        const external = join(root, 'external-record');
        writeFileSync(external, '{}', { mode: 0o600 });

        rmSync(originalClaim);
        symlinkSync(external, originalClaim);
        expect(store.claim(requestId, signature, issuedAt, issuedAt + 2_000)).toMatchObject({ state: 'unknown' });

        rmSync(originalClaim);
        linkSync(external, originalClaim);
        expect(store.claim(requestId, signature, issuedAt, issuedAt + 2_000)).toMatchObject({ state: 'unknown' });

        rmSync(originalClaim);
        writeFileSync(originalClaim, '{}', { mode: 0o644 });
        expect(store.claim(requestId, signature, issuedAt, issuedAt + 2_000)).toMatchObject({ state: 'unknown' });
    });

    it('does not recreate a bucket removed before completion', () => {
        const root = tempRoot();
        const store = new RpcReplayStore(root, scope, key);
        expect(store.claim(requestId, signature, issuedAt, issuedAt + 1_000)).toEqual({ state: 'claimed' });
        rmSync(bucketDirectory(root), { recursive: true });

        expect(store.complete(requestId, signature, issuedAt, 'encrypted-result')).toBe(false);
        expect(existsSync(bucketDirectory(root))).toBe(false);
    });

    it('keeps a bucket before its safe deletion boundary and removes it at the boundary', () => {
        const root = tempRoot();
        const store = new RpcReplayStore(root, scope, key);
        expect(store.claim(requestId, signature, issuedAt, issuedAt + 1_000)).toEqual({ state: 'claimed' });

        const boundary = 1_950_000;
        store.claim('00000000-0000-4000-8000-000000000202', 'next', 1_200_001, boundary - 1);
        expect(existsSync(bucketDirectory(root))).toBe(true);
        store.claim('00000000-0000-4000-8000-000000000203', 'next-2', 1_200_001, boundary);
        expect(existsSync(bucketDirectory(root))).toBe(false);
    });

    it('allows concurrent processes to clean the same expired bucket', async () => {
        const root = tempRoot();
        const store = new RpcReplayStore(root, scope, key);
        expect(store.claim(requestId, signature, issuedAt, issuedAt + 1_000)).toEqual({ state: 'claimed' });
        const start = join(root, 'cleanup-start');
        const readyA = join(root, 'cleanup-ready-a');
        const readyB = join(root, 'cleanup-ready-b');
        const workers = [
            claimInChild(root, readyA, start, {
                requestId: '00000000-0000-4000-8000-000000000204',
                signature: 'cleanup-a',
                issuedAt: 3_000_001,
                now: 3_001_000,
            }),
            claimInChild(root, readyB, start, {
                requestId: '00000000-0000-4000-8000-000000000205',
                signature: 'cleanup-b',
                issuedAt: 3_000_001,
                now: 3_001_000,
            }),
        ];
        await waitUntil(() => existsSync(readyA) && existsSync(readyB));
        writeFileSync(start, 'go');

        await expect(Promise.all(workers)).resolves.toEqual([{ state: 'claimed' }, { state: 'claimed' }]);
        expect(existsSync(bucketDirectory(root))).toBe(false);
    }, 15_000);

    it('rejects symlinked replay roots and bucket entries', () => {
        const parent = tempRoot();
        const target = join(parent, 'target');
        const link = join(parent, 'link');
        mkdirSync(target, { mode: 0o700 });
        symlinkSync(target, link, 'dir');
        expect(() => new RpcReplayStore(link, scope, key)).toThrow(/Unsafe RPC replay directory/u);

        const root = tempRoot();
        const store = new RpcReplayStore(root, scope, key);
        const unsafeBucket = join(scopeDirectory(root), '0');
        symlinkSync(target, unsafeBucket, 'dir');
        expect(() => store.claim(requestId, signature, issuedAt, 3_000_000)).toThrow(/Unsafe RPC replay bucket entry/u);
    });

    it('isolates stores by scope and encryption-key generation', () => {
        const root = tempRoot();
        const first = new RpcReplayStore(root, scope, key);
        const otherScope = new RpcReplayStore(root, `${scope}-other`, key);
        const otherKey = new RpcReplayStore(root, scope, new Uint8Array(32).fill(32));

        expect(first.claim(requestId, signature, issuedAt, issuedAt + 1_000)).toEqual({ state: 'claimed' });
        expect(otherScope.claim(requestId, signature, issuedAt, issuedAt + 1_000)).toEqual({ state: 'claimed' });
        expect(otherKey.claim(requestId, signature, issuedAt, issuedAt + 1_000)).toEqual({ state: 'claimed' });
        expect(readdirSync(root).filter((name) => /^[a-f0-9]{64}$/u.test(name))).toHaveLength(3);
    });

    it('applies the per-bucket capacity as a soft admission gate', () => {
        const root = tempRoot();
        const store = new RpcReplayStore(root, scope, key);
        const bucket = bucketDirectory(root);
        mkdirSync(bucket, { recursive: true, mode: 0o700 });
        for (let index = 0; index < 2_048; index += 1) {
            writeFileSync(join(bucket, `${index}.claim`), '{}');
        }

        expect(store.claim(requestId, signature, issuedAt, issuedAt + 1_000)).toEqual({ state: 'capacity' });
    });
});

it('reconciles copy results after daemon restart across request buckets without reusing changed arguments',()=>{
    const root = tempRoot();
    const open = () => new RpcReplayStore(root, scope, key, 86400000);
    const later = issuedAt + 6 * 3600000;
    expect(open().claimOperation(requestId,signature,issuedAt).state).toBe('claimed');
    expect(open().claimOperation(requestId,signature,later).state).toBe('unknown');
    expect(open().complete(requestId,signature,issuedAt,'ciphertext')).toBe(true);
    expect(open().claimOperation(requestId,signature,later)).toEqual({state:'completed', encryptedResult:'ciphertext'});
    expect(open().claimOperation(requestId,'other',later).state).toBe('conflict');
});
