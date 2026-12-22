import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { installCliRelease } from './cliUpdater';

const spawnNpm = vi.hoisted(() => vi.fn());
vi.mock('cross-spawn', () => ({ default: spawnNpm }));

const bytes = Buffer.from('test package');
const release = {
  version: '1.1.20',
  registryUrl: 'https://registry.npmjs.org',
  tarball: 'https://registry.npmjs.org/@artsum/agenthub/-/agenthub-1.1.20.tgz',
  integrity: 'sha512-' + createHash('sha512').update(bytes).digest('base64'),
};

function simulateNpm(errors: string[]) {
  const commands: string[][] = [];
  const directories: string[] = [];
  const installed: Buffer[] = [];
  spawnNpm.mockImplementation((_exe: string, args: string[], opts: { cwd: string }) => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough(), kill: vi.fn() });
    commands.push(args);
    const error = errors.shift();
    if (args[0] === 'pack') {
      directories.push(opts.cwd);
      if (!error) writeFileSync(join(opts.cwd, 'artsum-agenthub-1.1.20.tgz'), bytes);
    } else if (args.at(-1)?.endsWith('.tgz')) {
      installed.push(readFileSync(args.at(-1)!));
    }
    Promise.resolve().then(() => {
      if (error) child.stderr.write(error);
      child.emit('close', error ? 1 : 0, null);
    });
    return child;
  });
  return { commands, directories, installed };
}

afterEach(() => { vi.useRealTimers(); vi.resetAllMocks(); });

it('retries a not-yet-visible exact release before installing its verified archive once', async () => {
  vi.useFakeTimers();
  const calls = simulateNpm(['npm error code E404', 'npm error code ETARGET']);
  const result = installCliRelease(release);
  await vi.runAllTimersAsync();
  await result;
  expect(calls.commands.map(args => args[0])).toEqual(['pack', 'pack', 'pack', 'install']);
  expect(calls.commands[0]).toContain('@artsum/agenthub@1.1.20');
  expect(calls.commands[0]).toContain('--prefer-offline');
  expect(calls.commands[1]).toContain('--prefer-online');
  expect(calls.commands.every(args => args.includes('--ignore-scripts'))).toBe(true);
  expect(calls.installed).toEqual([bytes]);
  expect(calls.directories.every(dir => !existsSync(dir))).toBe(true);
});

it('bounds retries when a published archive stays missing', async () => {
  vi.useFakeTimers();
  const calls = simulateNpm(Array(6).fill('npm error code E404'));
  const failure = expect(installCliRelease(release)).rejects.toThrow(/E404/);
  await vi.runAllTimersAsync();
  await failure;
  expect(calls.commands.map(args => args[0])).toEqual(Array(5).fill('pack'));
  expect(calls.directories.every(dir => !existsSync(dir))).toBe(true);
});

it('never replaces the installed CLI on digest mismatch, even with cached bytes', async () => {
  const calls = simulateNpm([]);
  await expect(installCliRelease({ ...release, integrity: 'sha512-' + Buffer.alloc(64).toString('base64') })).rejects.toThrow(/integrity/i);
  expect(calls.commands.map(args => args[0])).toEqual(['pack']);
  expect(existsSync(calls.directories[0])).toBe(false);
});

it('does not retry authentication failures or retry a failed global install', async () => {
  const denied = simulateNpm(['npm error code E401']);
  await expect(installCliRelease(release)).rejects.toThrow(/E401/);
  expect(denied.commands).toHaveLength(1);
  const failed = simulateNpm(['', 'npm error code E404']);
  await expect(installCliRelease(release)).rejects.toThrow(/E404/);
  expect(failed.commands.map(args => args[0])).toEqual(['pack', 'install']);
});
