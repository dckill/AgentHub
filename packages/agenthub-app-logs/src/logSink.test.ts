import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { LogSink } from './logSink';

const temporaryDirectories: string[] = [];

afterEach(() => {
    for (const directory of temporaryDirectories.splice(0)) {
        rmSync(directory, { recursive: true, force: true });
    }
});

function createTemporaryDirectory(): string {
    const directory = mkdtempSync(join(tmpdir(), 'agenthub-log-sink-'));
    temporaryDirectories.push(directory);
    return directory;
}

describe('LogSink', () => {
    it('rotates before a record exceeds the configured single-file budget', () => {
        const directory = createTemporaryDirectory();
        const writes: Array<{ path: string; value: string }> = [];
        const sink = new LogSink({
            directory,
            maxFileBytes: 10,
            maxDirectoryBytes: 100,
            now: () => new Date('2026-09-05T01:02:03.000Z'),
            createStream: (path) => {
                writeFileSync(path, '');
                return {
                    writableNeedDrain: false,
                    write(value: string) {
                        writes.push({ path, value });
                        return true;
                    },
                    end() {},
                    on() {},
                };
            },
        });

        assert.equal(sink.write('123456'), true);
        assert.equal(sink.write('abcdef'), true);
        assert.equal(writes.length, 2);
        assert.notEqual(writes[0]?.path, writes[1]?.path);
        assert.match(writes[0]?.path ?? '', /\.log$/);
        assert.match(writes[1]?.path ?? '', /-1\.log$/);
    });

    it('rejects writes after the active stream reports an error', () => {
        const directory = createTemporaryDirectory();
        let onError: ((error: Error) => void) | undefined;
        const sink = new LogSink({
            directory,
            maxFileBytes: 100,
            maxDirectoryBytes: 100,
            createStream: () => ({
                writableNeedDrain: false,
                write: () => true,
                end() {},
                on(event: string, listener: (error: Error) => void) {
                    if (event === 'error') onError = listener;
                },
            }),
        });

        assert.equal(sink.write('first'), true);
        onError?.(new Error('disk full'));
        assert.equal(sink.write('second'), false);
    });

    it('prunes oldest completed files to the directory budget without deleting the active file', () => {
        const directory = createTemporaryDirectory();
        const removed: string[] = [];
        const sink = new LogSink({
            directory,
            maxFileBytes: 100,
            maxDirectoryBytes: 12,
            now: () => new Date('2026-09-05T01:02:03.000Z'),
            createStream: (path) => ({ writableNeedDrain: false, write: () => true, end() {}, on() {} }),
            listFiles: () => [
                { name: 'old.log', size: 10, mtimeMs: 1 },
                { name: 'new.log', size: 10, mtimeMs: 2 },
            ].filter((file) => !removed.includes(join(directory, file.name))),
            removeFile: (path) => removed.push(path),
        });

        sink.write('x');
        assert.deepEqual(sink.prunedFiles, ['old.log']);
        assert.deepEqual(removed, [join(directory, 'old.log')]);
    });
});
