import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname } from 'node:path';

import { atomicWritePrivateJson } from '@/utils/atomicPrivateJson';

export type TerminalOutboxEntry = { content: string; localId: string };
type LegacyJournalFile = { version: 1; messages: TerminalOutboxEntry[]; sessionEnd?: { sessionId: string; time: number; runnerEpoch?: number } };
type JournalFile = { version: 2; messages: TerminalOutboxEntry[]; sessionEnd?: { sessionId: string; time: number; runnerEpoch?: number } };
type JournalOperation =
  | { type: 'append'; entry: TerminalOutboxEntry }
  | { type: 'acknowledge'; localIds: string[] }
  | { type: 'session-end'; sessionEnd: { sessionId: string; time: number; runnerEpoch?: number } }
  | { type: 'consume-session-end' };

const COMPACT_AFTER_OPERATIONS = 256;
const COMPACT_AFTER_BYTES = 1024 * 1024;

function isEntry(value: unknown): value is TerminalOutboxEntry {
  return !!value && typeof value === 'object' && typeof (value as TerminalOutboxEntry).content === 'string'
    && typeof (value as TerminalOutboxEntry).localId === 'string' && (value as TerminalOutboxEntry).localId.length > 0;
}

function isSessionEnd(value: unknown): value is { sessionId: string; time: number; runnerEpoch?: number } {
  return !!value && typeof value === 'object' && typeof (value as { sessionId?: unknown }).sessionId === 'string'
    && typeof (value as { time?: unknown }).time === 'number'
    && (!('runnerEpoch' in value) || (typeof value.runnerEpoch === 'number' && Number.isSafeInteger(value.runnerEpoch) && value.runnerEpoch >= 0));
}

function normalizeMessages(messages: unknown): TerminalOutboxEntry[] {
  if (!Array.isArray(messages)) throw new Error('unsupported journal format');
  const seen = new Set<string>();
  return messages.filter(isEntry).filter((message) => {
    if (seen.has(message.localId)) return false;
    seen.add(message.localId);
    return true;
  }).map((message) => ({ ...message }));
}

function parseOperation(value: unknown): JournalOperation {
  if (!value || typeof value !== 'object') throw new Error('invalid journal operation');
  const operation = value as Partial<JournalOperation>;
  if (operation.type === 'append' && isEntry(operation.entry)) return { type: 'append', entry: operation.entry };
  if (operation.type === 'acknowledge' && Array.isArray(operation.localIds) && operation.localIds.every((id) => typeof id === 'string')) return { type: 'acknowledge', localIds: operation.localIds };
  if (operation.type === 'session-end' && isSessionEnd(operation.sessionEnd)) return { type: 'session-end', sessionEnd: operation.sessionEnd };
  if (operation.type === 'consume-session-end') return { type: 'consume-session-end' };
  throw new Error('invalid journal operation');
}

export class TerminalOutboxJournal {
  private readonly filePath: string;
  private messages: TerminalOutboxEntry[] | null = null;
  private sessionEnd: JournalFile['sessionEnd'] | undefined;
  private operationsSinceCheckpoint = 0;

  constructor(filePath: string) {
    this.filePath = filePath;
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
    chmodSync(dirname(filePath), 0o700);
  }

  load(): TerminalOutboxEntry[] {
    if (this.messages) return this.messages.map((message) => ({ ...message }));
    try {
      if (!existsSync(this.filePath)) {
        this.messages = [];
        this.writeCheckpoint();
        return [];
      }
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as Partial<LegacyJournalFile | JournalFile>;
      if (parsed.version !== 1 && parsed.version !== 2) throw new Error('unsupported journal format');
      this.messages = normalizeMessages(parsed.messages);
      this.sessionEnd = isSessionEnd(parsed.sessionEnd) ? { ...parsed.sessionEnd } : undefined;
      this.replayOperations();
      if (parsed.version === 1) this.writeCheckpoint();
      return this.messages.map((message) => ({ ...message }));
    } catch {
      this.quarantineCorruptFiles();
      this.messages = [];
      this.sessionEnd = undefined;
      this.operationsSinceCheckpoint = 0;
      this.writeCheckpoint();
      return [];
    }
  }

  append(entry: TerminalOutboxEntry): void {
    this.load();
    if (this.messages!.some((message) => message.localId === entry.localId)) return;
    this.record({ type: 'append', entry: { ...entry } });
  }

  acknowledge(localIds: string[]): void {
    this.load();
    const unique = [...new Set(localIds)];
    if (unique.length > 0) this.record({ type: 'acknowledge', localIds: unique });
  }

  markSessionEnd(sessionId: string, time: number, runnerEpoch?: number): void {
    this.load();
    this.record({ type: 'session-end', sessionEnd: { sessionId, time, ...(runnerEpoch === undefined ? {} : {runnerEpoch}) } });
  }

  pendingSessionEnd(): JournalFile['sessionEnd'] | null {
    this.load();
    return this.sessionEnd ? { ...this.sessionEnd } : null;
  }

  consumeSessionEnd(): JournalFile['sessionEnd'] | null {
    this.load();
    if (!this.sessionEnd) return null;
    const sessionEnd = { ...this.sessionEnd };
    this.record({ type: 'consume-session-end' });
    return sessionEnd;
  }

  private get operationsPath(): string { return `${this.filePath}.ops`; }

  private record(operation: JournalOperation): void {
    this.appendOperation(operation);
    this.apply(operation);
    this.operationsSinceCheckpoint += 1;
    if (this.operationsSinceCheckpoint >= COMPACT_AFTER_OPERATIONS || statSync(this.operationsPath).size >= COMPACT_AFTER_BYTES) this.compact();
  }

  private appendOperation(operation: JournalOperation): void {
    let descriptor: number | undefined;
    try {
      descriptor = openSync(this.operationsPath, 'a', 0o600);
      writeFileSync(descriptor, `${JSON.stringify(operation)}\n`, 'utf8');
      fsyncSync(descriptor);
    } finally {
      if (descriptor !== undefined) closeSync(descriptor);
    }
    chmodSync(this.operationsPath, 0o600);
  }

  private replayOperations(): void {
    if (!existsSync(this.operationsPath)) return;
    const encoded = readFileSync(this.operationsPath, 'utf8');
    const operations = encoded.split('\n');
    if (encoded.endsWith('\n')) operations.pop();
    else operations.pop(); // A crash before fsync can leave one incomplete final operation.
    for (const encoded of operations) {
      this.apply(parseOperation(JSON.parse(encoded)));
      this.operationsSinceCheckpoint += 1;
    }
  }

  private apply(operation: JournalOperation): void {
    const messages = this.messages!;
    if (operation.type === 'append') {
      if (!messages.some((message) => message.localId === operation.entry.localId)) messages.push({ ...operation.entry });
    } else if (operation.type === 'acknowledge') {
      const acknowledged = new Set(operation.localIds);
      this.messages = messages.filter((message) => !acknowledged.has(message.localId));
    } else if (operation.type === 'session-end') {
      this.sessionEnd = { ...operation.sessionEnd };
    } else {
      this.sessionEnd = undefined;
    }
  }

  private compact(): void {
    this.writeCheckpoint();
    let descriptor: number | undefined;
    try {
      descriptor = openSync(this.operationsPath, 'w', 0o600);
      fsyncSync(descriptor);
    } finally {
      if (descriptor !== undefined) closeSync(descriptor);
    }
    chmodSync(this.operationsPath, 0o600);
    this.operationsSinceCheckpoint = 0;
  }

  private writeCheckpoint(): void {
    atomicWritePrivateJson(this.filePath, {
      version: 2,
      messages: this.messages ?? [],
      ...(this.sessionEnd ? { sessionEnd: this.sessionEnd } : {}),
    } satisfies JournalFile);
  }

  private quarantineCorruptFiles(): void {
    for (const path of [this.filePath, this.operationsPath]) {
      if (!existsSync(path)) continue;
      try { renameSync(path, `${path}.corrupt-${Date.now()}-${randomUUID()}`); } catch { /* best effort */ }
    }
  }
}
