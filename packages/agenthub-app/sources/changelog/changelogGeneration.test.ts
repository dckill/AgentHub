import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';

it('regenerates the complete checked-in changelog directory byte-for-byte', () => {
    const root = mkdtempSync(join(tmpdir(), 'agenthub-changelog-'));
    try {
        const generator = join(root, 'sources/scripts/parseChangelog.ts');
        mkdirSync(join(root, 'sources/scripts'), { recursive: true });
        copyFileSync(resolve(__dirname, '../scripts/parseChangelog.ts'), generator);
        for (const name of ['CHANGELOG.md', 'CHANGELOG.en.md']) {
            copyFileSync(resolve(__dirname, '../..', name), join(root, name));
        }
        const output = join(root, 'sources/changelog');
        const expected = readdirSync(__dirname)
            .filter((name) => name.endsWith('.json'))
            .sort();
        for (let i = 0; i < 2; i++) {
            execFileSync(process.execPath, ['--import', require.resolve('tsx'), generator], { cwd: root });
            expect(readdirSync(output).sort()).toEqual(expected);
            for (const name of expected) {
                expect(readFileSync(join(output, name), 'utf8')).toEqual(readFileSync(join(__dirname, name), 'utf8'));
            }
        }
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}, 15_000);
