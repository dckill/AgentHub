import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const originalEnv = { ...process.env };

afterEach(() => {
  process.env = { ...originalEnv };
  vi.resetModules();
});

describe('CLI sensitive persistence permissions', () => {
  it('writes credentials, settings, sessions and daemon lock as 0600 under umask 022', async () => {
    const home = mkdtempSync(join(tmpdir(), 'agenthub-private-files-'));
    const oldUmask = process.umask(0o022);
    process.env.AGENTHUB_HOME_DIR = home;
    vi.resetModules();
    try {
      const persistence = await import('./persistence');
      const { configuration } = await import('./configuration');
      await persistence.writeCredentialsLegacy({ secret: new Uint8Array(32).fill(7), token: 'secret-token' });
      await persistence.updateSettings(settings => ({ ...settings, onboardingCompleted: true }));
      persistence.persistSession('session-1', {
        encryptionKey: 'secret-session-key', encryptionVariant: 'dataKey', seq: 1,
        metadataVersion: 1, agentStateVersion: 1, metadata: {} as any, savedAt: Date.now(),
      });
      const lock = await persistence.acquireDaemonLock(1, 1);
      expect(lock).not.toBeNull();

      for (const file of [configuration.privateKeyFile, configuration.settingsFile, configuration.sessionsFile, configuration.daemonLockFile]) {
        expect(statSync(file).mode & 0o777, file).toBe(0o600);
      }
      if (lock) await persistence.releaseDaemonLock(lock);
    } finally {
      process.umask(oldUmask);
      rmSync(home, { recursive: true, force: true });
    }
  });
});

it('isolates bad records and preserves newer runner identities on delayed updates', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agenthub-history-'));
  process.env.AGENTHUB_HOME_DIR = home;
  vi.resetModules();
  try {
    const { readFileSync, writeFileSync } = await import('node:fs');
    const { configuration } = await import('./configuration');
    const { persistSession, readPersistedSessions } = await import('./persistence');
    const row = { encryptionKey: Buffer.alloc(32).toString('base64'), encryptionVariant: 'legacy' as const,
      seq: 1, runnerEpoch: 7, metadataVersion: 4, agentStateVersion: 1,
      metadata: {path:'/repo'} as any, savedAt: Date.now() };
    writeFileSync(configuration.sessionsFile, JSON.stringify({sessions: {
      a: row, corrupt: null, b: row, invalid: {...row, encryptionKey: []},
      expired: {...row,savedAt: Date.now()-15*86400_000}
    }}));
    expect(Object.keys(readPersistedSessions())).toEqual(['a','b']);
    persistSession('a', {...row, runnerEpoch: 5, metadataVersion: 8});
    persistSession('b', {...row, metadataVersion: 2});
    persistSession('c', row);
    const restored = readPersistedSessions();
    expect(restored.a.runnerEpoch).toBe(7);
    expect(restored.b.metadataVersion).toBe(4);
    expect(restored.c.metadata.path).toBe('/repo');
    writeFileSync(configuration.sessionsFile, '{"sessions":{"a":');
    persistSession('other', row);
    expect(readFileSync(configuration.sessionsFile,'utf8')).toBe('{"sessions":{"a":');
  } finally { rmSync(home, { recursive: true, force: true }); }
});
