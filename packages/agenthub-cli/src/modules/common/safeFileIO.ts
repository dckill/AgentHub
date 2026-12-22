import { constants } from 'node:fs';
import { open, lstat, realpath, rename, link, unlink, mkdir, opendir, stat } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
export type FileTreeNode = {
    name: string;
    path: string;
    type: 'file' | 'directory';
    size: number;
    modified: number;
    children?: FileTreeNode[];
};
export const FILE_BYTE_LIMIT = 2 * 1024 * 1024;
let active = 0;
const waiting: Array<() => void> = [];
/** Bounds both in-flight buffers and retained queued requests across all managers. */
export async function withFileBudget<T>(operation: () => Promise<T>): Promise<T> {
    if (active >= 4) {
        if (waiting.length >= 32)
            throw new Error('Filesystem busy: retry later');
        await new Promise<void>(resolve => waiting.push(resolve));
    }
    else
        active++;
    try {
        return await operation();
    }
    finally {
        const next = waiting.shift();
        if (next)
            next();
        else
            active--;
    }
}
const writes = new Map<string, Promise<void>>();
async function serialized<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = writes.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(r => { release = r; });
    writes.set(key, current);
    await previous;
    try {
        return await operation();
    }
    finally {
        release();
        if (writes.get(key) === current)
            writes.delete(key);
    }
}
function number(value: number | undefined, fallback: number, maximum = Number.MAX_SAFE_INTEGER): number {
    const n = value ?? fallback;
    if (!Number.isSafeInteger(n) || n < 0 || n > maximum)
        throw new Error('Invalid file byte range or size limit');
    return n;
}
function contained(path: string, root: string) {
    const rel = relative(root, path);
    return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}
async function lockDirectory(fd: number): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        const child = spawn('flock', ['-x', '-w', '10', '3'], { stdio: ['ignore', 'ignore', 'ignore', fd] });
        child.once('error', reject);
        child.once('exit', code => code === 0 ? resolve() : reject(new Error('Filesystem write lock unavailable or timed out')));
    });
}
// Only parallelize leaves. Keep the parent descriptor pinned until all
// operations (including failures) settle, and never fan out recursively.
async function directoryBatches<T>(path: string, limit: number, visit: (name: string) => Promise<T>): Promise<T[]> {
    const result: T[] = [];
    const batch: string[] = [];
    const flush = async () => {
        const values = await Promise.allSettled(batch.map(visit));
        for (const value of values) {
            if (value.status === 'rejected') throw value.reason;
            result.push(value.value);
        }
        batch.length = 0;
    };
    for await (const entry of await opendir(path)) {
        if (result.length + batch.length >= limit) throw new Error('Directory entry limit exceeded');
        batch.push(entry.name);
        if (batch.length === 16) await flush();
    }
    if (batch.length) await flush();
    return result;
}

/**
 * Linux: every directory component is opened without following symlinks, then
 * operations use the pinned parent descriptor. A renamed parent remains the
 * same authorized directory; replacement symlinks cannot redirect operations.
 * Other platforms: conservative realpath/lstat checks preserve functionality,
 * but do NOT provide a sandbox against a local adversary changing parents.
 * Neither scheme protects against hard links or a malicious same-UID process.
 */
export class SafeFileIO {
    constructor(private readonly root: string, private readonly restricted: boolean) { }
    async withPath<T>(target: string, operation: (path: string) => Promise<T>, writeLock = false): Promise<T> {
        if (typeof target !== 'string' || !target || target.includes('\0'))
            throw new Error('Invalid file path');
        const absolute = resolve(this.root, target);
        const root = resolve(this.root);
        if (this.restricted && !contained(absolute, root))
            throw new Error('Access denied: Path outside working directory');
        const handles: FileHandle[] = [];
        try {
            if (process.platform === 'linux') {
                // Begin at / so replacement of an ancestor of the session root is also safe.
                let parent = await open('/', constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
                handles.push(parent);
                for (const component of dirname(absolute).split('/').filter(Boolean)) {
                    parent = await open(`/proc/self/fd/${parent.fd}/${component}`, constants.O_RDONLY | constants.O_DIRECTORY | (this.restricted ? constants.O_NOFOLLOW : 0));
                    await handles.pop()!.close();
                    handles.push(parent);
                }
                if (writeLock)
                    await lockDirectory(parent.fd);
                return await operation(`/proc/self/fd/${parent.fd}/${basename(absolute)}`);
            }
            if (this.restricted) {
                const canonicalRoot = await realpath(root);
                let current = root;
                for (const component of relative(root, absolute).split(sep).filter(Boolean)) {
                    current = join(current, component);
                    try {
                        if ((await lstat(current)).isSymbolicLink())
                            throw new Error('Access denied: symbolic link');
                    }
                    catch (error) {
                        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
                            throw error;
                    }
                }
                if (absolute !== root && !contained(await realpath(dirname(absolute)), canonicalRoot))
                    throw new Error('Access denied: resolved path outside working directory');
            }
            return await operation(absolute);
        }
        finally {
            await Promise.all(handles.reverse().map(handle => handle.close()));
        }
    }
    async directory<T>(target: string, operation: (path: string) => Promise<T>): Promise<T> {
        return this.withPath(target, async path => {
            if (process.platform !== 'linux') {
                if (!(await stat(path)).isDirectory()) throw new Error('Only directories are supported');
                return operation(path);
            }
            const fd = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | (this.restricted ? constants.O_NOFOLLOW : 0));
            try { return await operation(`/proc/self/fd/${fd.fd}`); }
            finally { await fd.close(); }
        });
    }
    async list(target: string) {
        return withFileBudget(() => this.directory(target, async (path) => {
            const result = await directoryBatches(path, 10000, async name => {
                const stats = await (this.restricted ? lstat : stat)(join(path, name));
                const type = stats.isDirectory() ? 'directory' as const : stats.isFile() ? 'file' as const : 'other' as const;
                return { name, type, size: stats.size, modified: stats.mtimeMs };
            });
            result.sort((a, b) => (a.type === 'directory' ? 0 : 1) - (b.type === 'directory' ? 0 : 1) || a.name.localeCompare(b.name));
            return { success: true, entries: result };
        }));
    }
    async tree(target: string, maxDepth: number) {
        number(maxDepth, 0, 32);
        return withFileBudget(() => this.withPath(target, async (pinned) => {
            let count = 0;
            const walk = async (path: string, logical: string, depth: number): Promise<FileTreeNode | null> => {
                if (++count > 10000)
                    throw new Error('Directory tree entry limit exceeded');
                const linkStats = await lstat(path);
                const stats = this.restricted || !linkStats.isSymbolicLink() ? linkStats : await stat(path);
                if (!stats.isDirectory() && !stats.isFile())
                    return null;
                const node: FileTreeNode = { name: basename(logical) || logical, path: logical, type: stats.isDirectory() ? 'directory' : 'file', size: stats.size, modified: stats.mtimeMs };
                if (node.type === 'directory' && !linkStats.isSymbolicLink() && depth < maxDepth) {
                    const fd = process.platform === 'linux' ? await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW) : undefined;
                    try {
                        const stable = fd ? `/proc/self/fd/${fd.fd}` : path;
                        const visit = (name: string) => walk(join(stable, name), join(logical, name), depth + 1);
                        if (depth + 1 === maxDepth) {
                            const leaves = await directoryBatches(stable, 10000 - count, visit);
                            node.children = leaves.filter((child): child is FileTreeNode => child !== null);
                        } else {
                            node.children = [];
                            for await (const entry of await opendir(stable)) {
                                const child = await visit(entry.name);
                                if (child) node.children.push(child);
                            }
                        }
                        node.children.sort((a, b) => (a.type === 'directory' ? 0 : 1) - (b.type === 'directory' ? 0 : 1) || a.name.localeCompare(b.name));
                    }
                    finally {
                        await fd?.close();
                    }
                }
                return node;
            };
            const tree = await walk(pinned, resolve(this.root, target), 0);
            if (!tree)
                throw new Error('Only regular files and directories are supported');
            return { success: true, tree };
        }));
    }
    async createDirectory(target: string) {
        return withFileBudget(() => this.withPath(target, async (path) => { await mkdir(path); return { success: true }; }));
    }
    async delete(target: string) {
        return withFileBudget(() => serialized(resolve(this.root, target), () => this.withPath(target, async (path) => {
            if (!(await (this.restricted ? lstat : stat)(path)).isFile())
                throw new Error('Only regular files can be deleted');
            await unlink(path);
            return { success: true };
        }, process.platform === 'linux')));
    }
    private async regular(path: string): Promise<FileHandle> {
        const fd = await open(path, constants.O_RDONLY | constants.O_NONBLOCK | (this.restricted ? constants.O_NOFOLLOW : 0));
        try {
            if (!(await fd.stat()).isFile())
                throw new Error('Only regular files are supported');
            return fd;
        }
        catch (error) {
            await fd.close();
            throw error;
        }
    }
    async read(data: {
        path: string;
        maxSize?: number;
        offset?: number;
        length?: number;
    }) {
        const max = number(data.maxSize, FILE_BYTE_LIMIT, FILE_BYTE_LIMIT);
        const offset = number(data.offset, 0);
        const length = Math.min(number(data.length, max, FILE_BYTE_LIMIT), max);
        if (offset > Number.MAX_SAFE_INTEGER - length) throw new Error('Invalid file byte range');
        return withFileBudget(() => this.withPath(data.path, async (path) => {
            const fd = await this.regular(path);
            try {
                // Most previews are small even though the caller allows up to 2 MiB.
                let buffer = Buffer.alloc(Math.min(16 * 1024, length));
                let bytesRead = 0;
                while (bytesRead < length) {
                    if (bytesRead === buffer.length) {
                        const expanded = Buffer.alloc(length);
                        buffer.copy(expanded);
                        buffer = expanded;
                    }
                    const result = await fd.read(buffer, bytesRead, buffer.length - bytesRead, offset + bytesRead);
                    if (!result.bytesRead)
                        break;
                    bytesRead += result.bytesRead;
                }
                const totalSize = (await fd.stat()).size;
                let chunk = buffer.subarray(0, bytesRead);
                const truncated = offset + bytesRead < totalSize;
                const ranged = data.offset !== undefined || data.length !== undefined;
                if (!ranged && truncated) {
                    const newline = chunk.lastIndexOf(10);
                    if (newline > 0)
                        chunk = chunk.subarray(0, newline);
                }
                return { success: true, content: chunk.toString('base64'), totalSize, truncated, ...(ranged ? { offset, bytesRead: chunk.length } : {}) };
            }
            finally {
                await fd.close();
            }
        }));
    }
    async write(data: {
        path: string;
        content: string;
        expectedHash?: string | null;
    }) {
        if (typeof data.content !== 'string' || data.content.length > 4 * Math.ceil(FILE_BYTE_LIMIT / 3))
            throw new Error('File exceeds write size limit');
        if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data.content))
            throw new Error('Invalid base64 content');
        if (data.expectedHash != null && !/^[a-f0-9]{64}$/.test(data.expectedHash))
            throw new Error('Invalid expected hash');
        return withFileBudget(async () => {
        const target = !this.restricted && data.expectedHash != null ? await realpath(resolve(this.root, data.path)) : data.path;
        return serialized(resolve(this.root, target), () => this.withPath(target, async (path) => {
            const buffer = Buffer.from(data.content, 'base64');
            if (buffer.length > FILE_BYTE_LIMIT || buffer.toString('base64') !== data.content)
                throw new Error('Invalid base64 content or size');
            let mode = 0o600;
            if (data.expectedHash != null) {
                const fd = await this.regular(path);
                try {
                    const stats = await fd.stat();
                    mode = stats.mode & 0o777;
                    if (stats.size > FILE_BYTE_LIMIT)
                        throw new Error('Existing file exceeds hash size limit');
                    const hash = createHash('sha256');
                    const chunk = Buffer.alloc(64 * 1024);
                    let total = 0;
                    for (;;) {
                        const { bytesRead } = await fd.read(chunk, 0, Math.min(chunk.length, FILE_BYTE_LIMIT + 1 - total), total);
                        if (!bytesRead)
                            break;
                        total += bytesRead;
                        if (total > FILE_BYTE_LIMIT)
                            throw new Error('Existing file exceeds hash size limit');
                        hash.update(chunk.subarray(0, bytesRead));
                    }
                    if (hash.digest('hex') !== data.expectedHash)
                        throw new Error('File hash mismatch');
                }
                finally {
                    await fd.close();
                }
            }
            const temp = join(dirname(path), `.agenthub-${randomUUID()}.tmp`);
            let created = false;
            try {
                const fd = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
                created = true;
                try {
                    await fd.writeFile(buffer);
                    await fd.chmod(mode);
                    await fd.sync();
                }
                finally {
                    await fd.close();
                }
                // link publishes a fully written new inode atomically and never replaces.
                if (data.expectedHash == null) {
                    await link(temp, path);
                    await unlink(temp);
                    created = false;
                }
                else {
                    await rename(temp, path);
                    created = false;
                }
                if (process.platform === 'linux') {
                    const parent = await open(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
                    try {
                        await parent.sync();
                    }
                    finally {
                        await parent.close();
                    }
                }
                return { success: true, hash: createHash('sha256').update(buffer).digest('hex') };
            }
            finally {
                if (created)
                    await unlink(temp).catch(() => { });
            }
        }, process.platform === 'linux'));
        });
    }
}
