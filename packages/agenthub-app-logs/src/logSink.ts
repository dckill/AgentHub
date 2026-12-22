import { createWriteStream, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

type LogFile = { name: string; size: number; mtimeMs: number };

type WritableLogStream = {
    readonly writableNeedDrain: boolean;
    write(value: string): boolean;
    end(): void;
    on(event: 'error', listener: (error: Error) => void): void;
};

export type LogSinkOptions = {
    directory: string;
    maxFileBytes: number;
    maxDirectoryBytes: number;
    now?: () => Date;
    createStream?: (path: string) => WritableLogStream;
    listFiles?: () => LogFile[];
    removeFile?: (path: string) => void;
};

/**
 * Owns local log rotation and its bounded retention budget. A failed or
 * backpressured stream rejects new records so the HTTP layer can return 503.
 */
export class LogSink {
    private readonly now: () => Date;
    private readonly createStream: (path: string) => WritableLogStream;
    private readonly listFiles: () => LogFile[];
    private readonly removeFile: (path: string) => void;
    private stream: WritableLogStream | null = null;
    private activePath: string | null = null;
    private activeBytes = 0;
    private failed = false;
    readonly prunedFiles: string[] = [];

    constructor(private readonly options: LogSinkOptions) {
        if (options.maxFileBytes < 1 || options.maxDirectoryBytes < 1) {
            throw new Error('Log retention budgets must be positive');
        }
        mkdirSync(options.directory, { recursive: true });
        this.now = options.now ?? (() => new Date());
        this.createStream = options.createStream ?? ((path) => createWriteStream(path, { flags: 'a' }));
        this.listFiles = options.listFiles ?? (() => readdirSync(options.directory)
            .filter((name) => name.endsWith('.log'))
            .map((name) => {
                const stat = statSync(join(options.directory, name));
                return { name, size: stat.size, mtimeMs: stat.mtimeMs };
            }));
        this.removeFile = options.removeFile ?? unlinkSync;
        this.pruneCompletedFiles();
    }

    get writableNeedDrain(): boolean {
        return this.failed || this.stream?.writableNeedDrain === true;
    }

    write(line: string): boolean {
        if (this.writableNeedDrain) return false;
        const bytes = Buffer.byteLength(line);
        if (!this.stream || (this.activeBytes > 0 && this.activeBytes + bytes > this.options.maxFileBytes)) {
            this.rotate();
        }
        if (!this.stream || this.failed) return false;
        const accepted = this.stream.write(line);
        this.activeBytes += bytes;
        return accepted;
    }

    close(): void {
        this.stream?.end();
        this.stream = null;
        this.activePath = null;
        this.activeBytes = 0;
    }

    private rotate(): void {
        this.stream?.end();
        const path = this.nextPath();
        const stream = this.createStream(path);
        stream.on('error', () => {
            this.failed = true;
        });
        this.stream = stream;
        this.activePath = path;
        this.activeBytes = 0;
        this.pruneCompletedFiles();
    }

    private nextPath(): string {
        const date = this.now();
        const pad = (value: number) => String(value).padStart(2, '0');
        const prefix = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`;
        const names = new Set(this.listFiles().map((file) => file.name));
        for (let index = 0; ; index += 1) {
            const name = `${prefix}${index === 0 ? '' : `-${index}`}.log`;
            if (!names.has(name)) return join(this.options.directory, name);
        }
    }

    private pruneCompletedFiles(): void {
        const files = this.listFiles()
            .filter((file) => join(this.options.directory, file.name) !== this.activePath)
            .sort((left, right) => left.mtimeMs - right.mtimeMs);
        let total = files.reduce((sum, file) => sum + file.size, 0);
        while (total > this.options.maxDirectoryBytes && files.length > 0) {
            const oldest = files.shift()!;
            this.removeFile(join(this.options.directory, oldest.name));
            this.prunedFiles.push(oldest.name);
            total -= oldest.size;
        }
    }
}
