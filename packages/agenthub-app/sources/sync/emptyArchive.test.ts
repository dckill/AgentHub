import { expect, it } from 'vitest';
import { canPruneEmptyArchive, historyExcerpt } from './emptyArchive';
import type { Session } from './storageTypes';
import type { Message } from './typesMessage';

it('retains thread bindings, local work and ambiguous records', () => {
    const now = Date.now();
    const old = now - 172800000;
    const row = {
        seq: 0,
        active: false,
        activeAt: old,
        updatedAt: old,
        runnerEpoch: 1,
        metadata: {
            flavor: 'codex',
            machineId: 'm',
            lifecycleState: 'archived',
        },
    } as Session;
    expect(canPruneEmptyArchive(row, now)).toBe(true);
    for (const patch of [
        { codexThreadId: 'id' },
        { claudeSessionId: 'id' },
        { officialMirror: { id: 'x', provider: 'codex' as const } },
        { lifecycleState: 'running' },
        { flavor: 'other' },
        { name: 'mine' },
        { parentSessionId: 'p' },
    ]) {
        expect(canPruneEmptyArchive({ ...row, metadata: { ...row.metadata!, ...patch } }, now)).toBe(false);
    }
    for (const patch of [
        { seq: 1 },
        { active: true },
        { metadata: null },
        { draft: 'unsent' },
        { updatedAt: now },
        { runnerEpoch: undefined },
    ]) {
        expect(canPruneEmptyArchive({ ...row, ...patch }, now)).toBe(false);
    }
});
it('builds an editable excerpt in time order without tool output or thinking', () => {
    expect(
        historyExcerpt([
            { kind: 'agent-text', createdAt: 2, text: 'reply' },
            { kind: 'user-text', createdAt: 1, text: 'hi' },
            { kind: 'agent-text', isThinking: true, text: 'hidden' },
            { kind: 'tool-call' },
        ] as Message[]),
    ).toBe('User: hi\n\nAssistant: reply');
});
