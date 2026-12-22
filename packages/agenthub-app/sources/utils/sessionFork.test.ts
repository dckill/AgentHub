import { describe, expect, it } from 'vitest';

import { getSessionForkSource } from './sessionFork';

describe('getSessionForkSource', () => {
    it('returns a Claude fork source when the session has a Claude session id', () => {
        expect(getSessionForkSource({
            id: 'agenthub-claude',
            metadata: {
                flavor: 'claude',
                machineId: 'machine-1',
                path: '/tmp/project',
                claudeSessionId: '93a9705e-bc6a-406d-8dce-8acc014dedbd',
            },
        } as any)).toEqual({
            kind: 'claude',
            sessionId: 'agenthub-claude',
            machineId: 'machine-1',
            directory: '/tmp/project',
            claudeSessionId: '93a9705e-bc6a-406d-8dce-8acc014dedbd',
        });
    });

    it('returns a Codex fork source when the session has a Codex thread id', () => {
        expect(getSessionForkSource({
            id: 'agenthub-codex',
            metadata: {
                flavor: 'codex',
                machineId: 'machine-1',
                path: '/tmp/project',
                codexThreadId: '019ccca5-726b-7c61-b914-16de27dfab6e',
            },
        } as any)).toEqual({
            kind: 'codex',
            sessionId: 'agenthub-codex',
            machineId: 'machine-1',
            directory: '/tmp/project',
            codexThreadId: '019ccca5-726b-7c61-b914-16de27dfab6e',
        });
    });

    it('returns null when required fork metadata is missing', () => {
        expect(getSessionForkSource({
            id: 'missing',
            metadata: {
                flavor: 'codex',
                machineId: 'machine-1',
                path: '/tmp/project',
            },
        } as any)).toBeNull();
    });
});

it('only selects the exact or unambiguous fork point', async () => {
    const { selectForkPoint } = await import('./sessionFork');
    const points = [{ id: 'a', text: 'continue' }, { id: 'b', text: 'continue' }];
    expect(selectForkPoint(points, 'b', 'continue')).toBe('b');
    expect(selectForkPoint(points, undefined, 'continue')).toBeNull();
    expect(selectForkPoint(points.slice(0, 1), undefined, ' continue ')).toBe('a');
    expect(selectForkPoint(points.slice(0, 1), 'missing', 'continue')).toBeNull();
});
