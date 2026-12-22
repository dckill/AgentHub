import { describe, expect, it } from 'vitest';
import { canControlRuntime, orderTasks, shiftQueue } from './nativeControl';

describe('native controls', () => {
    const owner = { account: 1, epoch: 3, generation: 'cli', controller: true, active: true };
    it('invalidates an open dialog on a change of owner, account, runner or session activity', () => {
        expect(canControlRuntime(owner, owner)).toBe(true);
        for (const change of [
            { account: 2 },
            { account: null },
            { epoch: 4 },
            { generation: 'next' },
            { controller: false },
            { active: false },
        ]) {
            expect(canControlRuntime(owner, { ...owner, ...change })).toBe(false);
        }
        expect(canControlRuntime({ ...owner, controller: false }, owner)).toBe(false);
    });
    it('orders parents ahead of children, tolerates cycles and missing parents', () => {
        const task = (id: string, parentId?: string) => ({ id, parentId, title: id, status: 'running' as const });
        expect(
            orderTasks([task('b', 'a'), task('a'), task('c', 'd'), task('d', 'c'), task('e', 'f')]).map(
                ({ task, depth }) => [task.id, depth],
            ),
        ).toEqual([
            ['a', 0],
            ['b', 1],
            ['e', 0],
            ['c', 0],
            ['d', 1],
        ]);
    });
    it('submits a complete permutation without modifying the original queue', () => {
        const ids = ['1', '2', '3'];
        expect(shiftQueue(ids, 1)).toEqual(['2', '1', '3']);
        expect(ids).toEqual(['1', '2', '3']);
        expect(shiftQueue(ids, 0)).toEqual(ids);
    });
});

import { QueueIntents, nativeReceiptRejected } from './nativeControl';

it('keeps the intent on ambiguous replies and separates explicit rejections', () => {
    const intents = new QueueIntents();
    expect(intents.reserve('a', () => 'one')).toBe('one');
    expect(intents.reserve('a', () => 'two')).toBe('one');
    expect(intents.reserve('b', () => 'three')).toBe('three');
    expect(nativeReceiptRejected({ remoteCode: 'INVALID_REQUEST' })).toBe(true);
    expect(nativeReceiptRejected({ remoteCode: 'RESULT_UNKNOWN' })).toBe(false);
    expect(nativeReceiptRejected(new Error('transport'))).toBe(false);
    intents.settle('one');
    expect(intents.reserve('a', () => 'four')).toBe('four');
});
