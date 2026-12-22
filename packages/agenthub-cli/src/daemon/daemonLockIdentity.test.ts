import { afterEach, describe, expect, it, vi } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const originalEnv = { ...process.env };
afterEach(() => { process.env = { ...originalEnv }; vi.resetModules(); });

describe('daemon lock owner identity', () => {
  it('reclaims a PID-reused lock and never deletes a replacement owner lock', async () => {
    const home = mkdtempSync(join(tmpdir(), 'agenthub-owner-lock-'));
    process.env.AGENTHUB_HOME_DIR = home;
    vi.resetModules();
    try {
      const { configuration } = await import('@/configuration');
      const { readProcessIdentity } = await import('./processIdentity');
      const persistence = await import('@/persistence');
      const identity = (await readProcessIdentity(process.pid))!;
      writeFileSync(configuration.daemonLockFile, JSON.stringify({
        ownerNonce: 'stale-owner', processIdentity: { ...identity, startMarker: `${identity.startMarker}-reused` },
      }), { mode: 0o600 });

      const lock = await persistence.acquireDaemonLock(1, 1, { ownerNonce: 'new-owner', processIdentity: identity });
      expect(lock).not.toBeNull();
      expect(JSON.parse(readFileSync(configuration.daemonLockFile, 'utf8')).ownerNonce).toBe('new-owner');

      writeFileSync(configuration.daemonLockFile, JSON.stringify({ ownerNonce: 'replacement-owner', processIdentity: identity }), { mode: 0o600 });
      await persistence.releaseDaemonLock(lock!);
      expect(existsSync(configuration.daemonLockFile)).toBe(true);
      expect(JSON.parse(readFileSync(configuration.daemonLockFile, 'utf8')).ownerNonce).toBe('replacement-owner');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('leaves an undeletable lock fail-closed and reclaims it only after stale identity is proven', async () => {
    const home = mkdtempSync(join(tmpdir(), 'agenthub-owner-lock-readonly-'));
    process.env.AGENTHUB_HOME_DIR = home;
    vi.resetModules();
    try {
      const { configuration } = await import('@/configuration');
      const { readProcessIdentity } = await import('./processIdentity');
      const persistence = await import('@/persistence');
      const identity = (await readProcessIdentity(process.pid))!;
      const lock = await persistence.acquireDaemonLock(1, 1, { ownerNonce: 'same-owner', processIdentity: identity });
      expect(lock).not.toBeNull();

      chmodSync(home, 0o500);
      await persistence.releaseDaemonLock(lock!);
      expect(existsSync(configuration.daemonLockFile)).toBe(true);

      chmodSync(home, 0o700);
      writeFileSync(configuration.daemonLockFile, JSON.stringify({
        ownerNonce: 'stale-owner',
        processIdentity: { ...identity, startMarker: `${identity.startMarker}-stale` },
      }), { mode: 0o600 });
      const recovered = await persistence.acquireDaemonLock(1, 1, { ownerNonce: 'recovered-owner', processIdentity: identity });
      expect(recovered).not.toBeNull();
      expect(JSON.parse(readFileSync(configuration.daemonLockFile, 'utf8')).ownerNonce).toBe('recovered-owner');
      await persistence.releaseDaemonLock(recovered!);
      expect(existsSync(configuration.daemonLockFile)).toBe(false);
    } finally {
      chmodSync(home, 0o700);
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe('daemon lock handover', () => {
  it('does not release the replacement lock twice through an old handle', async () => {
    const home = mkdtempSync(join(tmpdir(), 'agenthub-double-release-'));
    process.env.AGENTHUB_HOME_DIR = home;
    vi.resetModules();
    const persistence = await import('@/persistence');
    const { configuration } = await import('@/configuration');
    const old = await persistence.acquireDaemonLock(1, 1);
    expect(old).not.toBeNull();
    await persistence.releaseDaemonLock(old!);
    const current = await persistence.acquireDaemonLock(1, 1);
    try {
      expect(current).not.toBeNull();
      await persistence.releaseDaemonLock(old!);
      expect(existsSync(configuration.daemonLockFile)).toBe(true);
    } finally {
      if (current) await persistence.releaseDaemonLock(current);
      rmSync(home, { recursive: true, force: true });
    }
  });

  it.each(['replaced', 'unknown', 'renamed'] as const)('keeps a live lock when the process probe is %s', async scenario => {
    const home = mkdtempSync(join(tmpdir(), 'agenthub-live-lock-'));
    process.env.AGENTHUB_HOME_DIR = home;
    vi.resetModules();
    const probe = await import('./processIdentity');
    const identity = (await probe.readProcessIdentity(process.pid))!;
    const { configuration } = await import('@/configuration');
    const persistence = await import('@/persistence');
    const original = { ownerNonce: 'original', processIdentity: identity };
    const replacement = { ownerNonce: 'winner', processIdentity: identity };
    writeFileSync(configuration.daemonLockFile, JSON.stringify(original), { mode: 0o600 });
    const mock = vi.spyOn(probe, 'readProcessIdentity').mockImplementationOnce(async () => {
      if (scenario === 'unknown') return null;
      if (scenario === 'renamed') return { ...identity, executablePath: identity.executablePath + ' (deleted)' };
      writeFileSync(configuration.daemonLockFile, JSON.stringify(replacement));
      return { ...identity, startMarker: 'recycled' };
    });
    const lock = await persistence.acquireDaemonLock(1, 1, { ownerNonce: 'late', processIdentity: identity });
    try {
      expect(lock).toBeNull();
      expect(JSON.parse(readFileSync(configuration.daemonLockFile, 'utf8'))).toEqual(scenario === 'replaced' ? replacement : original);
    } finally {
      mock.mockRestore();
      if (lock) await persistence.releaseDaemonLock(lock);
      rmSync(home, { recursive: true, force: true });
    }
  });
});
