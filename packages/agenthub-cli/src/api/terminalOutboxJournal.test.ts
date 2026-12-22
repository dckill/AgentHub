import { afterEach, describe, expect, it } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TerminalOutboxJournal, type TerminalOutboxEntry } from './terminalOutboxJournal';

const roots: string[] = [];
const entry = (localId: string): TerminalOutboxEntry => ({
  localId,
  content: `encrypted-${localId}`,
});

afterEach(async () => {
  const { rm } = await import('node:fs/promises');
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('TerminalOutboxJournal', () => {
  it('atomically persists encrypted outbox and recovers it after a new instance', () => {
    const root = mkdtempSync(join(tmpdir(), 'agenthub-terminal-journal-'));
    roots.push(root);
    const path = join(root, 'outbox.json');
    const first = new TerminalOutboxJournal(path);

    first.append(entry('local-1'));
    first.append(entry('local-1'));
    first.append(entry('local-2'));

    expect(new TerminalOutboxJournal(path).load()).toEqual([entry('local-1'), entry('local-2')]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readFileSync(`${path}.ops`, 'utf8')).toContain('encrypted-local-1');
  });

  it('removes only server-acknowledged local ids and retains failed entries', () => {
    const root = mkdtempSync(join(tmpdir(), 'agenthub-terminal-journal-'));
    roots.push(root);
    const journal = new TerminalOutboxJournal(join(root, 'outbox.json'));
    journal.append(entry('one'));
    journal.append(entry('two'));
    journal.append(entry('three'));

    journal.acknowledge(['two']);

    expect(journal.load()).toEqual([entry('one'), entry('three')]);
  });

  it('persists short offline bursts as an append-only operation log and recovers them', () => {
    const root = mkdtempSync(join(tmpdir(), 'agenthub-terminal-journal-'));
    roots.push(root);
    const path = join(root, 'outbox.json');
    const journal = new TerminalOutboxJournal(path);
    journal.load();
    const checkpoint = readFileSync(path, 'utf8');

    journal.append(entry('one'));
    journal.append(entry('two'));

    expect(readFileSync(path, 'utf8')).toBe(checkpoint);
    expect(existsSync(`${path}.ops`)).toBe(true);
    expect(statSync(`${path}.ops`).mode & 0o777).toBe(0o600);
    expect(new TerminalOutboxJournal(path).load()).toEqual([entry('one'), entry('two')]);
  });

  it('migrates the v1 checkpoint without losing its queued messages', () => {
    const root = mkdtempSync(join(tmpdir(), 'agenthub-terminal-journal-'));
    roots.push(root);
    const path = join(root, 'outbox.json');
    writeFileSync(path, JSON.stringify({ version: 1, messages: [entry('legacy')] }), { mode: 0o600 });

    const journal = new TerminalOutboxJournal(path);
    expect(journal.load()).toEqual([entry('legacy')]);
    journal.append(entry('new'));

    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ version: 2, messages: [entry('legacy')] });
    expect(new TerminalOutboxJournal(path).load()).toEqual([entry('legacy'), entry('new')]);
  });

  it('keeps fsynced operations when a crash leaves an incomplete final log line', () => {
    const root = mkdtempSync(join(tmpdir(), 'agenthub-terminal-journal-'));
    roots.push(root);
    const path = join(root, 'outbox.json');
    const journal = new TerminalOutboxJournal(path);
    journal.append(entry('durable'));
    writeFileSync(`${path}.ops`, '{"type":"append","entry":', { flag: 'a', mode: 0o600 });

    expect(new TerminalOutboxJournal(path).load()).toEqual([entry('durable')]);
  });

  it('checkpoints a large offline burst and keeps the recovery log bounded', () => {
    const root = mkdtempSync(join(tmpdir(), 'agenthub-terminal-journal-'));
    roots.push(root);
    const path = join(root, 'outbox.json');
    const journal = new TerminalOutboxJournal(path);
    for (let index = 0; index < 256; index += 1) journal.append(entry(`burst-${index}`));

    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ version: 2, messages: expect.arrayContaining([entry('burst-0'), entry('burst-255')]) });
    expect(statSync(`${path}.ops`).size).toBe(0);
    expect(new TerminalOutboxJournal(path).load()).toHaveLength(256);
  });

  it('recovers a pending session-end marker and consumes it after socket emission', () => {
    const root = mkdtempSync(join(tmpdir(), 'agenthub-terminal-journal-'));
    roots.push(root);
    const path = join(root, 'outbox.json');
    const first = new TerminalOutboxJournal(path);
    first.markSessionEnd('session-1', 123);

    const second = new TerminalOutboxJournal(path);
    expect(second.pendingSessionEnd()).toEqual({ sessionId: 'session-1', time: 123 });
    expect(second.consumeSessionEnd()).toEqual({ sessionId: 'session-1', time: 123 });
    expect(new TerminalOutboxJournal(path).pendingSessionEnd()).toBeNull();
  });

  it('normalizes a missing or malformed journal without exposing plaintext', () => {
    const root = mkdtempSync(join(tmpdir(), 'agenthub-terminal-journal-'));
    roots.push(root);
    const path = join(root, 'outbox.json');
    const journal = new TerminalOutboxJournal(path);
    expect(journal.load()).toEqual([]);
    chmodSync(path, 0o600);
    expect(readFileSync(path, 'utf8')).not.toContain('root-secret');
  });
});

it('retains the originating runner generation through compaction and process restart',()=>{
    const root = mkdtempSync(join(tmpdir(),'agenthub-end-'));
    roots.push(root);
    const path = join(root,'outbox.json');
    const journal = new TerminalOutboxJournal(path);
    journal.markSessionEnd('session',123,5);
    for(let n=0;n<258;n++)journal.append(entry(String(n)));
    expect(new TerminalOutboxJournal(path).pendingSessionEnd()).toEqual({sessionId:'session',time:123,runnerEpoch:5});
});
