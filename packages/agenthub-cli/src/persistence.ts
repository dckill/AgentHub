import { SESSION_MAX_AGE_MS, olderSessionRevision } from './daemon/sessionHistory';
/**
 * Minimal persistence functions for agenthub CLI
 * 
 * Handles settings and private key storage in ~/.agenthub/ or local .agenthub/
 */

import { FileHandle } from 'node:fs/promises'
import { chmod, link, readFile, writeFile, mkdir, open, unlink, rename, stat } from 'node:fs/promises'
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { constants } from 'node:fs'
import { configuration } from '@/configuration'
import * as z from 'zod';
import { encodeBase64, decodeBase64 } from '@/api/encryption';
import type { Metadata } from '@/api/types';
import { logger } from '@/ui/logger';
import type { ProcessIdentity } from '@/daemon/processIdentity';
import { randomUUID } from 'node:crypto';
import { probeExternalProcessState } from '@/daemon/externalProcessMonitor';
import { readProcessIdentity } from '@/daemon/processIdentity';
import { atomicWritePrivateJson } from '@/utils/atomicPrivateJson';

export const SandboxConfigSchema = z.object({
  enabled: z.boolean().default(false),
  workspaceRoot: z.string().optional(),
  sessionIsolation: z.enum(['strict', 'workspace', 'custom']).default('workspace'),
  customWritePaths: z.array(z.string()).default([]),
  denyReadPaths: z.array(z.string()).default(['~/.ssh', '~/.aws', '~/.gnupg']),
  extraWritePaths: z.array(z.string()).default(['/tmp']),
  denyWritePaths: z.array(z.string()).default(['.env']),
  networkMode: z.enum(['blocked', 'allowed', 'custom']).default('allowed'),
  allowedDomains: z.array(z.string()).default([]),
  deniedDomains: z.array(z.string()).default([]),
  allowLocalBinding: z.boolean().default(true),
});

export type SandboxConfig = z.infer<typeof SandboxConfigSchema>;

// Settings schema version: Integer for overall Settings structure compatibility
// Incremented when Settings structure changes (e.g., adding profiles array was v1→v2)
// Used for migration logic in readSettings()
export const SUPPORTED_SCHEMA_VERSION = 2;

interface Settings {
  schemaVersion: number
  onboardingCompleted: boolean
  machineId?: string
  machineIdConfirmedByServer?: boolean
  daemonAutoStartWhenRunningAgentHub?: boolean
  chromeMode?: boolean
  sandboxConfig?: SandboxConfig
}

const defaultSettings: Settings = {
  schemaVersion: SUPPORTED_SCHEMA_VERSION,
  onboardingCompleted: false,
  sandboxConfig: undefined,
}

/**
 * Migrate settings from old schema versions to current
 * Always backwards compatible - preserves all data
 */
function migrateSettings(raw: any, fromVersion: number): any {
  let migrated = { ...raw };

  // Future migrations go here:
  // if (fromVersion < 3) { ... }

  return migrated;
}

/**
 * Daemon state persisted locally (different from API DaemonState)
 * This is written to disk by the daemon to track its local process state
 */
export interface DaemonLocallyPersistedState {
  pid: number;
  httpPort: number;
  controlToken?: string;
  ownerNonce?: string;
  processIdentity?: ProcessIdentity;
  startTime: string;
  startedWithCliVersion: string;
  lastHeartbeat?: string;
  heartbeatAt?: number;
  heartbeatIntervalMs?: number;
  transportHealth?: 'offline' | 'pending' | 'ready' | 'degraded' | 'auth-rejected';
  daemonLogPath?: string;
}

export async function readSettings(): Promise<Settings> {
  if (!existsSync(configuration.settingsFile)) {
    return { ...defaultSettings }
  }

  try {
    // Read raw settings
    const content = await readFile(configuration.settingsFile, 'utf8')
    const raw = JSON.parse(content)

    // Check schema version (default to 1 if missing)
    const schemaVersion = raw.schemaVersion ?? 1;

    // Warn if schema version is newer than supported
    if (schemaVersion > SUPPORTED_SCHEMA_VERSION) {
      logger.warn(
        `⚠️ Settings schema v${schemaVersion} > supported v${SUPPORTED_SCHEMA_VERSION}. ` +
        'Update agenthub-cli for full functionality.'
      );
    }

    // Migrate if needed
    const migrated = migrateSettings(raw, schemaVersion);

    if (migrated.sandboxConfig !== undefined) {
      try {
        migrated.sandboxConfig = SandboxConfigSchema.parse(migrated.sandboxConfig);
      } catch (error: any) {
        logger.warn(`⚠️ Invalid sandbox config - skipping. Error: ${error.message}`);
        migrated.sandboxConfig = undefined;
      }
    }

    // Merge with defaults to ensure all required fields exist
    return { ...defaultSettings, ...migrated };
  } catch (error: any) {
    logger.warn(`Failed to read settings: ${error.message}`);
    // Return defaults on any error
    return { ...defaultSettings }
  }
}

export async function writeSettings(settings: Settings): Promise<void> {
  if (!existsSync(configuration.agentHubHomeDir)) {
    await mkdir(configuration.agentHubHomeDir, { recursive: true, mode: 0o700 })
  }

  // Ensure schema version is set before writing
  const settingsWithVersion = {
    ...settings,
    schemaVersion: settings.schemaVersion ?? SUPPORTED_SCHEMA_VERSION
  };

  await writeFile(configuration.settingsFile, JSON.stringify(settingsWithVersion, null, 2), { mode: 0o600 })
  await chmod(configuration.settingsFile, 0o600)
}

/**
 * Atomically update settings with multi-process safety via file locking
 * @param updater Function that takes current settings and returns updated settings
 * @returns The updated settings
 */
export async function updateSettings(
  updater: (current: Settings) => Settings | Promise<Settings>
): Promise<Settings> {
  // Timing constants
  const LOCK_RETRY_INTERVAL_MS = 100;  // How long to wait between lock attempts
  const MAX_LOCK_ATTEMPTS = 50;        // Maximum number of attempts (5 seconds total)
  const STALE_LOCK_TIMEOUT_MS = 10000; // Consider lock stale after 10 seconds

  const lockFile = configuration.settingsFile + '.lock';
  const tmpFile = configuration.settingsFile + '.tmp';
  let fileHandle;
  let attempts = 0;

  // Acquire exclusive lock with retries
  while (attempts < MAX_LOCK_ATTEMPTS) {
    try {
      // O_CREAT | O_EXCL | O_WRONLY = create exclusively, fail if exists
      fileHandle = await open(lockFile, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      break;
    } catch (err: any) {
      if (err.code === 'EEXIST') {
        // Lock file exists, wait and retry
        attempts++;
        await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_INTERVAL_MS));

        // Check for stale lock
        try {
          const stats = await stat(lockFile);
          if (Date.now() - stats.mtimeMs > STALE_LOCK_TIMEOUT_MS) {
            await unlink(lockFile).catch(() => { });
          }
        } catch {
          // Best effort: a missing or unreadable lock only means stale cleanup can retry later.
        }
      } else {
        throw err;
      }
    }
  }

  if (!fileHandle) {
    throw new Error(`Failed to acquire settings lock after ${MAX_LOCK_ATTEMPTS * LOCK_RETRY_INTERVAL_MS / 1000} seconds`);
  }

  try {
    // Read current settings with defaults
    const current = await readSettings() || { ...defaultSettings };

    // Apply update
    const updated = await updater(current);

    // Ensure directory exists
    if (!existsSync(configuration.agentHubHomeDir)) {
      await mkdir(configuration.agentHubHomeDir, { recursive: true, mode: 0o700 });
    }

    // Write atomically using rename
    await writeFile(tmpFile, JSON.stringify(updated, null, 2), { mode: 0o600 });
    await rename(tmpFile, configuration.settingsFile); // Atomic on POSIX
    await chmod(configuration.settingsFile, 0o600);

    return updated;
  } finally {
    // Release lock
    await fileHandle.close();
    await unlink(lockFile).catch(() => { }); // Remove lock file
  }
}

//
// Authentication
//

const credentialsSchema = z.object({
  token: z.string(),
  refreshToken: z.string().optional(),
  secret: z.string().base64().nullish(), // Legacy
  encryption: z.object({
    publicKey: z.string().base64(),
    machineKey: z.string().base64()
  }).nullish()
})

export type Credentials = {
  token: string,
  refreshToken?: string,
  encryption: {
    type: 'legacy', secret: Uint8Array
  } | {
    type: 'dataKey', publicKey: Uint8Array, machineKey: Uint8Array
  }
}

export async function readCredentials(): Promise<Credentials | null> {
  if (!existsSync(configuration.privateKeyFile)) {
    return null
  }
  try {
    const keyBase64 = (await readFile(configuration.privateKeyFile, 'utf8'));
    const credentials = credentialsSchema.parse(JSON.parse(keyBase64));
    if (credentials.secret) {
      return {
        token: credentials.token,
        refreshToken: credentials.refreshToken,
        encryption: {
          type: 'legacy',
          secret: new Uint8Array(Buffer.from(credentials.secret, 'base64'))
        }
      };
    } else if (credentials.encryption) {
      return {
        token: credentials.token,
        refreshToken: credentials.refreshToken,
        encryption: {
          type: 'dataKey',
          publicKey: new Uint8Array(Buffer.from(credentials.encryption.publicKey, 'base64')),
          machineKey: new Uint8Array(Buffer.from(credentials.encryption.machineKey, 'base64'))
        }
      }
    }
  } catch {
    return null
  }
  return null
}

export async function writeCredentialsLegacy(credentials: { secret: Uint8Array, token: string, refreshToken?: string }): Promise<void> {
  if (!existsSync(configuration.agentHubHomeDir)) {
    await mkdir(configuration.agentHubHomeDir, { recursive: true, mode: 0o700 })
  }
  atomicWritePrivateJson(configuration.privateKeyFile, {
    secret: encodeBase64(credentials.secret),
    token: credentials.token,
    refreshToken: credentials.refreshToken
  });
}

export async function writeCredentialsDataKey(credentials: { publicKey: Uint8Array, machineKey: Uint8Array, token: string, refreshToken?: string }): Promise<void> {
  if (!existsSync(configuration.agentHubHomeDir)) {
    await mkdir(configuration.agentHubHomeDir, { recursive: true, mode: 0o700 })
  }
  atomicWritePrivateJson(configuration.privateKeyFile, {
    encryption: { publicKey: encodeBase64(credentials.publicKey), machineKey: encodeBase64(credentials.machineKey) },
    token: credentials.token,
    refreshToken: credentials.refreshToken
  });
}

export async function writeCredentials(credentials: Credentials): Promise<void> {
  if (credentials.encryption.type === 'legacy') {
    return writeCredentialsLegacy({ secret: credentials.encryption.secret, token: credentials.token, refreshToken: credentials.refreshToken });
  }
  return writeCredentialsDataKey({
    publicKey: credentials.encryption.publicKey,
    machineKey: credentials.encryption.machineKey,
    token: credentials.token,
    refreshToken: credentials.refreshToken,
  });
}

export async function clearCredentials(): Promise<void> {
  if (existsSync(configuration.privateKeyFile)) {
    await unlink(configuration.privateKeyFile);
  }
}

export async function clearMachineId(): Promise<void> {
  await updateSettings(settings => ({
    ...settings,
    machineId: undefined
  }));
}

/**
 * Read daemon state from local file
 */
export async function readDaemonState(): Promise<DaemonLocallyPersistedState | null> {
  try {
    if (!existsSync(configuration.daemonStateFile)) {
      return null;
    }
    const content = await readFile(configuration.daemonStateFile, 'utf-8');
    return JSON.parse(content) as DaemonLocallyPersistedState;
  } catch (error) {
    // State corrupted somehow :(
    console.error(`[PERSISTENCE] Daemon state file corrupted: ${configuration.daemonStateFile}`, error);
    return null;
  }
}

/**
 * Write daemon state to local file (synchronously for atomic operation)
 */
export function writeDaemonState(state: DaemonLocallyPersistedState): void {
  atomicWritePrivateJson(configuration.daemonStateFile, state);
}

/**
 * Clean up daemon state file and lock file
 */
export async function clearDaemonState(): Promise<void> {
  if (existsSync(configuration.daemonStateFile)) {
    await unlink(configuration.daemonStateFile);
  }
}

type DaemonLockOwner = { ownerNonce: string; processIdentity: ProcessIdentity };
const lockOwners = new WeakMap<FileHandle, {nonce:string;path:string}>();

async function staleDaemonOwner(content: string): Promise<boolean> {
  if (/^[1-9]\d*$/.test(content)) {
    const pid = Number(content);
    return Number.isSafeInteger(pid) && await probeExternalProcessState(pid) === 'exited';
  }
  const { processIdentity: expected } = JSON.parse(content) as DaemonLockOwner;
  if (!Number.isSafeInteger(expected?.pid) || expected.pid < 1 || !expected.startMarker) return false;
  const actual = await readProcessIdentity(expected.pid);
  // A transient CIM/procfs failure or an executable renamed during upgrade
  // does not prove that the process died. Only a different birth or boot does.
  if (!actual) return await probeExternalProcessState(expected.pid) === 'exited';
  return expected.startMarker !== actual.startMarker ||
    !!(expected.bootId && actual.bootId && expected.bootId !== actual.bootId);
}

async function writeOwnerFile(path: string, owner: DaemonLockOwner): Promise<FileHandle> {
  const handle = await open(path, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(owner));
    await handle.sync();
    return handle;
  } catch (error) {
    await handle.close().catch(() => {});
    await unlink(path).catch(() => {});
    throw error;
  }
}

/** Publish a complete owner record without overwriting a concurrent claimant. */
export async function acquireDaemonLock(
  maxAttempts: number = 5,
  delayIncrementMs: number = 200,
  owner?: DaemonLockOwner,
): Promise<FileHandle | null> {
  return acquireProcessLock(configuration.daemonLockFile, maxAttempts, delayIncrementMs, owner);
}

async function acquireProcessLock(path: string, maxAttempts: number, delayIncrementMs: number, owner?: DaemonLockOwner) {
  const identity = owner?.processIdentity ?? await readProcessIdentity(process.pid);
  if (!identity) return null;
  const lockOwner = owner ?? { ownerNonce: randomUUID(), processIdentity: identity };
  const staged = path + '.' + randomUUID() + '.tmp';
  const candidate = await writeOwnerFile(staged, lockOwner);
  try {
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        let handle = candidate;
        try {
          // link is exclusive. A crash before publication leaves only a private
          // temporary file, never a permanently empty daemon lock.
          await link(staged, path);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (!['ENOTSUP', 'EOPNOTSUPP', 'EPERM', 'ENOSYS'].includes(code ?? '')) throw error;
          // Non-linkable filesystems retain exclusive creation semantics.
          handle = await writeOwnerFile(path, lockOwner);
        }
        lockOwners.set(handle, { nonce:lockOwner.ownerNonce, path });
        return handle;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        try {
          const observed = readFileSync(path, 'utf8');
          if (await staleDaemonOwner(observed.trim()) && readFileSync(path, 'utf8') === observed) {
            // Do not unlink a new winner while awaiting a process identity probe.
            unlinkSync(path);
            attempt--;
            continue;
          }
        } catch {
          // Unclear ownership must not displace an existing process.
        }
      }
      if (attempt < maxAttempts) await new Promise(resolve => setTimeout(resolve, attempt * delayIncrementMs));
    }
    return null;
  } finally {
    if (!lockOwners.has(candidate)) await candidate.close().catch(() => {});
    await unlink(staged).catch(() => {});
  }
}

export async function releaseDaemonLock(lockHandle: FileHandle): Promise<void> {
  const claim = lockOwners.get(lockHandle);
  if (!claim) return;
  const {nonce:expectedNonce,path} = claim;
  // Claim this cleanup before the first await, including concurrent release calls.
  lockOwners.delete(lockHandle);
  await lockHandle.close().catch(() => {});
  try {
    const content = readFileSync(path, 'utf8');
    if ((JSON.parse(content) as DaemonLockOwner).ownerNonce === expectedNonce) {
      unlinkSync(path);
    }
  } catch {
    // A missing, malformed or inaccessible lock is left for the next owner check.
  }
}

export async function withReviewLock<T>(path: string, work: () => Promise<T>): Promise<T> {
  const handle = await acquireProcessLock(path, 1, 0);
  if (!handle) throw new Error('A review is already active or ownership is uncertain');
  try { return await work(); }
  finally { await releaseDaemonLock(handle); }
}

// ─── Session persistence (survives daemon restarts) ───

export type PersistedSession = {
  encryptionKey: string;
  encryptionVariant: 'legacy' | 'dataKey';
  seq: number;
  runnerEpoch?: number;
  metadataVersion: number;
  agentStateVersion: number;
  metadata: Metadata;
  savedAt: number;
};

type SessionsFile = {
  sessions: Record<string, PersistedSession>;
};

// Reading for an update must distinguish an absent file from an unreadable
// snapshot. Otherwise the next registration can erase the entire history.
function loadSessionHistory(): Record<string, PersistedSession> {
  const sessions: Record<string, PersistedSession> = Object.create(null);
  let contents: string;
  try {
    contents = readFileSync(configuration.sessionsFile, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return sessions;
    throw error;
  }
  const data = JSON.parse(contents) as SessionsFile;
  if (!data?.sessions || typeof data.sessions !== 'object' || Array.isArray(data.sessions))
    throw new Error('Invalid session history');
  const now = Date.now();
  for (const [id, item] of Object.entries(data.sessions)) {
    if (!item || !Number.isFinite(item.savedAt) || now - item.savedAt >= SESSION_MAX_AGE_MS ||
        typeof item.encryptionKey !== 'string' || Buffer.from(item.encryptionKey, 'base64').length !== 32 ||
        !['legacy','dataKey'].includes(item.encryptionVariant) ||
        !item.metadata || typeof item.metadata.path !== 'string' ||
        ![item.seq, item.metadataVersion, item.agentStateVersion, item.runnerEpoch ?? 0]
          .every(n => Number.isSafeInteger(n) && n >= 0)) continue;
    sessions[id] = item;
  }
  return sessions;
}

export function readPersistedSessions(): Record<string, PersistedSession> {
  try {
    return loadSessionHistory();
  } catch {
    logger.debug('[PERSISTENCE] Unable to load session history, preserving original file');
    return Object.create(null);
  }
}

export function persistSession(sessionId: string, session: PersistedSession): void {
  try {
    const existing = loadSessionHistory();
    if (olderSessionRevision(session, existing[sessionId])) return;
    existing[sessionId] = session;
    atomicWritePrivateJson(configuration.sessionsFile, { sessions: existing });
  } catch (error) {
    logger.debug(`[PERSISTENCE] Failed to persist session ${sessionId}:`, error);
  }
}
