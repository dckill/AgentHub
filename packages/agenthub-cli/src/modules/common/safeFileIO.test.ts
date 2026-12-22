import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, open, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { SafeFileIO, FILE_BYTE_LIMIT, withFileBudget } from './safeFileIO';
const roots: string[] = [];
async function setup() {
    const root = await mkdtemp(join(tmpdir(), 'agenthub-safe-'));
    roots.push(root);
    return { root, io: new SafeFileIO(root, true) };
}
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });
describe('bounded filesystem RPC IO', () => {
    it('rejects static parent and final symlink escape', async () => {
        const { root, io } = await setup();
        const outside = await setup();
        await writeFile(join(outside.root, 'secret'), 'outside');
        await symlink(outside.root, join(root, 'escape'));
        await symlink(join(outside.root, 'secret'), join(root, 'file'));
        await expect(io.read({ path: 'escape/secret' })).rejects.toThrow();
        await expect(io.read({ path: 'file' })).rejects.toThrow();
    });
    it('caps ranges and rejects unsafe numbers without allocating requested length', async () => {
        const { root, io } = await setup();
        await writeFile(join(root, 'file'), 'abc');
        for (const params of [{ length: FILE_BYTE_LIMIT + 1 }, { maxSize: FILE_BYTE_LIMIT + 1 }, { offset: Number.MAX_SAFE_INTEGER + 1 }, { length: -1 }, { offset: NaN }]) {
            await expect(io.read({ path: 'file', ...params })).rejects.toThrow();
        }
        expect((await io.read({ path: 'file', offset: 1, length: 2 })).content).toBe(Buffer.from('bc').toString('base64'));
        await expect(io.read({ path: '.' })).rejects.toThrow(/regular/);
    });
    it('creates exactly once under concurrent requests and updates with serialized CAS', async () => {
        const { root, io } = await setup();
        const content = Buffer.from('original').toString('base64');
        const creates = await Promise.allSettled([io.write({ path: 'file', content }), io.write({ path: 'file', content })]);
        expect(creates.filter(r => r.status === 'fulfilled')).toHaveLength(1);
        const hash = createHash('sha256').update('original').digest('hex');
        const updates = await Promise.allSettled(['one', 'two'].map(s => io.write({ path: 'file', content: Buffer.from(s).toString('base64'), expectedHash: hash })));
        expect(updates.filter(r => r.status === 'fulfilled')).toHaveLength(1);
        expect(await readFile(join(root, 'file'), 'utf8')).toMatch(/one|two/);
        expect(await readdir(root)).toEqual(['file']);
    });
    it('rejects malformed base64 and preserves old bytes on failed hash', async () => {
        const { root, io } = await setup();
        await writeFile(join(root, 'file'), 'original');
        await expect(io.write({ path: 'new', content: '!!!!' })).rejects.toThrow(/base64/);
        await expect(io.write({ path: 'file', content: 'bmV3', expectedHash: '0'.repeat(64) })).rejects.toThrow(/hash mismatch/);
        expect(await readFile(join(root, 'file'), 'utf8')).toBe('original');
        expect(await readdir(root)).toEqual(['file']);
    });
    it.runIf(process.platform === 'linux')('pins the parent directory across replacement by an outside symlink', async () => {
        const { root, io } = await setup();
        const outside = await setup();
        await mkdir(join(root, 'parent'));
        await writeFile(join(root, 'parent', 'file'), 'inside');
        await writeFile(join(outside.root, 'file'), 'outside');
        await io.withPath('parent/file', async (path) => {
            await rename(join(root, 'parent'), join(root, 'moved'));
            await symlink(outside.root, join(root, 'parent'));
            expect(await readFile(path, 'utf8')).toBe('inside');
        });
    });
    it('bounds the global operation queue', async () => {
        let release!: () => void;
        const barrier = new Promise<void>(r => { release = r; });
        const pending = Array.from({ length: 36 }, () => withFileBudget(() => barrier));
        await expect(withFileBudget(() => barrier)).rejects.toThrow(/busy/);
        release();
        await Promise.all(pending);
    });
    it.runIf(process.platform !== 'win32')('rejects FIFO without waiting for a writer', async () => {
        const { root, io } = await setup();
        await promisify(execFile)('mkfifo', [join(root, 'fifo')]);
        await expect(io.read({ path: 'fifo' })).rejects.toThrow(/regular/);
        const machine = new SafeFileIO(root, false);
        await expect(machine.read({ path: 'fifo' })).rejects.toThrow(/regular/);
    });
    it('bounds sparse file reads and reports only actual short-read bytes', async () => {
        const { root, io } = await setup();
        const path = join(root, 'sparse');
        const fd = await open(path, 'w+');
        await fd.truncate(FILE_BYTE_LIMIT * 4);
        await fd.close();
        const result = await io.read({ path: 'sparse', length: FILE_BYTE_LIMIT });
        expect(Buffer.from(result.content, 'base64')).toHaveLength(FILE_BYTE_LIMIT);
        expect(result.truncated).toBe(true);
        await writeFile(path, 'abcdef');
        const probe = await open(path, 'r');
        const prototype = Object.getPrototypeOf(probe);
        await probe.close();
        const original = prototype.read;
        vi.spyOn(prototype, 'read').mockImplementation(function (this: any, ...args: any[]) { args[2] = Math.min(args[2], 2); return original.apply(this, args); });
        expect(Buffer.from((await io.read({ path: 'sparse', length: 12 })).content, 'base64').toString()).toBe('abcdef');
    });
    it('preserves old data and cleans private temporary files after write failure', async () => {
        const { root, io } = await setup();
        const path = join(root, 'file');
        await writeFile(path, 'old');
        const fd = await open(path, 'r');
        const prototype = Object.getPrototypeOf(fd);
        await fd.close();
        vi.spyOn(prototype, 'writeFile').mockRejectedValueOnce(new Error('injected disk failure'));
        await expect(io.write({ path: 'file', content: 'bmV3', expectedHash: createHash('sha256').update('old').digest('hex') })).rejects.toThrow(/disk failure/);
        expect(await readFile(path, 'utf8')).toBe('old');
        expect(await readdir(root)).toEqual(['file']);
    });
    it('uses private permissions for new files and refuses hashing oversized files', async () => {
        const { root, io } = await setup();
        await io.write({ path: 'file', content: 'bmV3' });
        if (process.platform !== 'win32')
            expect((await stat(join(root, 'file'))).mode & 0o777).toBe(0o600);
        const fd = await open(join(root, 'file'), 'r+');
        await fd.truncate(FILE_BYTE_LIMIT + 1);
        await fd.close();
        await expect(io.write({ path: 'file', content: '', expectedHash: '0'.repeat(64) })).rejects.toThrow(/hash size/);
    });
    it('does not traverse symlinks through list, tree, mkdir or delete', async () => {
        const { root, io } = await setup();
        const outside = await setup();
        await writeFile(join(outside.root, 'file'), 'secret');
        await symlink(outside.root, join(root, 'escape'));
        await expect(io.list('escape')).rejects.toThrow();
        expect((await io.tree('.', 2)).tree.children?.find(n => n.name === 'escape')).toBeUndefined();
        await expect(io.createDirectory('escape/new')).rejects.toThrow();
        await expect(io.delete('escape/file')).rejects.toThrow();
        expect(await readFile(join(outside.root, 'file'), 'utf8')).toBe('secret');
    });
    it.runIf(process.platform === 'linux')('serializes the same expected hash across independent runner processes', async () => {
        const { root } = await setup();
        await writeFile(join(root, 'file'), 'original');
        const expectedHash = createHash('sha256').update('original').digest('hex');
        const script = join(root, 'writer.ts');
        await writeFile(script, `import {SafeFileIO} from ${JSON.stringify(fileURLToPath(new URL('./safeFileIO.ts', import.meta.url)))};
  const io=new SafeFileIO(process.argv[2],true);
  io.write({path:'file',content:Buffer.from(process.argv[3]).toString('base64'),expectedHash:${JSON.stringify(expectedHash)}}).then(()=>process.stdout.write('OK')).catch(e=>process.stdout.write('ERR:'+e.message));`);
        const tsx = createRequire(import.meta.url).resolve('tsx/cli');
        const results = await Promise.all(['one', 'two'].map(value => promisify(execFile)(process.execPath, [tsx, script, root, value])));
        expect(results.map(r => r.stdout).sort()).toEqual(['ERR:File hash mismatch', 'OK']);
    });
    it.runIf(process.platform === 'linux')('does not redirect a write after the parent was swapped for a symlink', async () => {
        const { root, io } = await setup();
        const outside = await setup();
        await mkdir(join(root, 'parent'));
        await writeFile(join(outside.root, 'file'), 'outside');
        const original = io.withPath.bind(io);
        vi.spyOn(io, 'withPath').mockImplementation((target, operation, lock) => original(target, async (pinned) => {
            await rename(join(root, 'parent'), join(root, 'moved'));
            await symlink(outside.root, join(root, 'parent'));
            return operation(pinned);
        }, lock));
        await io.write({ path: 'parent/file', content: 'aW5zaWRl' });
        expect(await readFile(join(root, 'moved', 'file'), 'utf8')).toBe('inside');
        expect(await readFile(join(outside.root, 'file'), 'utf8')).toBe('outside');
    });
    it('accepts the exact byte limit and rejects one extra byte', async () => {
        const { io } = await setup();
        await io.write({ path: 'max', content: Buffer.alloc(FILE_BYTE_LIMIT).toString('base64') });
        await expect(io.write({ path: 'extra', content: Buffer.alloc(FILE_BYTE_LIMIT + 1).toString('base64') })).rejects.toThrow();
    });
    it('stops wide directory enumeration at the entry budget', async () => {
        const { root, io } = await setup();
        for (let i = 0; i < 10001; i += 100)
            await Promise.all(Array.from({ length: Math.min(100, 10001 - i) }, (_, j) => writeFile(join(root, String(i + j)), '')));
        await expect(io.list('.')).rejects.toThrow(/entry limit/);
        await expect(io.tree('.', 1)).rejects.toThrow(/entry limit/);
    }, 30000);
    it('preserves basic read/write and browsing through the non-Linux fallback', async () => {
        const {root,io}=await setup(); const descriptor=Object.getOwnPropertyDescriptor(process,'platform')!;
        try {
            Object.defineProperty(process,'platform',{...descriptor,value:'darwin'});
            await io.createDirectory('sub');
            await io.write({path:'sub/file',content:'b2s='});
            expect((await io.read({path:'sub/file'})).content).toBe('b2s=');
            expect((await io.list('sub')).entries[0].name).toBe('file');
            expect((await io.tree('.',2)).tree.children?.[0].children?.[0].name).toBe('file');
        } finally { Object.defineProperty(process,'platform',descriptor); }
    });
    it('honors the byte cap when a regular file grows during a short read', async () => {
        const {root,io}=await setup(); const path=join(root,'growing'); await writeFile(path,'abc');
        const probe=await open(path,'r'); const prototype=Object.getPrototypeOf(probe); await probe.close();
        const original=prototype.read; let first=true;
        vi.spyOn(prototype,'read').mockImplementation(async function(this:any,...args:any[]) {
            const result=await original.apply(this,args);
            if(first) {first=false;await writeFile(path,'abcdefghi');}
            return result;
        });
        const result=await io.read({path:'growing',length:4});
        expect(Buffer.from(result.content,'base64').toString()).toBe('abcd');
        expect(result.truncated).toBe(true); expect(result.totalSize).toBe(9);
    });

    it('preserves machine symlink read, update, classification and unlink behavior', async()=>{
        const {root}=await setup(); const io=new SafeFileIO(root,false);
        await mkdir(join(root,'dir')); await writeFile(join(root,'dir','file'),'old');
        await symlink(join(root,'dir'),join(root,'dir-link'));
        await symlink(join(root,'dir','file'),join(root,'file-link'));
        expect(Buffer.from((await io.read({path:'file-link'})).content,'base64').toString()).toBe('old');
        await io.write({path:'file-link',content:'bmV3',expectedHash:createHash('sha256').update('old').digest('hex')});
        expect(await readFile(join(root,'dir','file'),'utf8')).toBe('new');
        expect((await io.list('.')).entries.find(n=>n.name==='dir-link')?.type).toBe('directory');
        expect((await io.tree('.',2)).tree.children?.find(n=>n.name==='dir-link')).not.toHaveProperty('children');
        await io.delete('file-link');
        expect(await readFile(join(root,'dir','file'),'utf8')).toBe('new');
    });

});
