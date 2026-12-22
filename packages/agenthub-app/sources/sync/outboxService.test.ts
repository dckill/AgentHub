import { describe, expect, it } from 'vitest';
import { OutboxService } from './outboxService';

describe('OutboxService', () => {
    it('tracks queued messages and active sends as pending work', () => {
        const outbox = new OutboxService();

        expect(outbox.hasPending()).toBe(false);
        outbox.enqueue('s1', { localId: 'l1', content: 'hello' });
        expect(outbox.getPending('s1')).toEqual([{ localId: 'l1', content: 'hello' }]);
        expect(outbox.hasPending()).toBe(true);

        outbox.deletePending('s1');
        const controller = outbox.startSend('s1');
        expect(controller.signal.aborted).toBe(false);
        expect(outbox.hasPending()).toBe(true);
        outbox.finishSend('s1', controller);
        expect(outbox.hasPending()).toBe(false);
    });

    it('aborts active sends and returns sessions whose queues were cleared', () => {
        const outbox = new OutboxService();
        outbox.enqueue('s1', { localId: 'l1', content: 'hello' });
        outbox.enqueue('s2', { localId: 'l2', content: 'world' });
        const controller = outbox.startSend('s3');

        expect(outbox.failAll().sort()).toEqual(['s1', 's2']);
        expect(controller.signal.aborted).toBe(true);
        expect(outbox.hasPending()).toBe(false);
    });

    it('does not let an account A completion clear account B send state', () => {
        const outbox = new OutboxService();
        const accountAController = outbox.startSend('same-session');
        outbox.failAll();
        const accountBController = outbox.startSend('same-session');

        outbox.finishSend('same-session', accountAController);

        expect(accountBController.signal.aborted).toBe(false);
        expect(outbox.hasPending()).toBe(true);
    });
});

it('restores encrypted messages only for the same account and removes acknowledged entries', () => {
    const disk = new Map<string, string>();
    const storage = { getString: (key: string) => disk.get(key), set: (key: string, value: string) => disk.set(key, value), delete: (key: string) => disk.delete(key) };
    const first = new OutboxService();
    first.attach(storage, 'server:a');
    first.enqueue('s1', { localId: 'original', content: 'ciphertext' });
    expect(new OutboxService().attach(storage, 'server:b')).toEqual([]);
    const restarted = new OutboxService();
    expect(restarted.attach(storage, 'server:a')).toEqual(['s1']);
    expect(restarted.getPending('s1')).toEqual([{ localId: 'original', content: 'ciphertext' }]);
    restarted.deletePending('s1');
    expect(new OutboxService().attach(storage, 'server:a')).toEqual([]);
});

it('retains delayed sends until acknowledged and aborts a deleted session', () => {
    const outbox = new OutboxService();
    outbox.enqueue('s', { localId: 'first', content: 'encrypted' });
    const controller = outbox.startSend('s');
    expect(outbox.pendingSessionIds()).toEqual(['s']);
    expect(outbox.hasPending()).toBe(true);
    outbox.clearSession('s');
    expect(controller.signal.aborted).toBe(true);
    expect(outbox.pendingSessionIds()).toEqual([]);
});

it('keeps a photo and its prompt together; ignores discard while delivery is in flight', () => {
    const box = new OutboxService();
    const messages = [{ localId: 'image', content: 'photo' }, { localId: 'text', content: 'prompt' }];
    box.enqueueGroup('s', messages);
    box.enqueue('s', { localId: 'next', content: 'other' });
    const send = box.startSend('s');
    expect(box.discard('s', 'text')).toBe(false);
    box.finishSend('s', send);
    box.markError('s', 'blocked');
    expect(box.snapshot('s')).toMatchObject({ state: 'blocked', ids: ['text', 'next'] });
    expect(box.discard('s', 'text')).toBe(true);
    expect(box.getPending('s')?.map(item => item.localId)).toEqual(['next']);
});

it('keeps confirmed offline actions separate by account and requires the same session revision on retry', () => {
    const disk = new Map<string, string>();
    const storage = { getString: (key: string) => disk.get(key), set: (key: string, value: string) => disk.set(key, value), delete: (key: string) => disk.delete(key) };
    const box = new OutboxService();
    box.attach(storage, 'a');
    box.deferAction('s', 'archive', 7);
    box.deferAction('s', 'archive', 7);
    const other = new OutboxService();
    other.attach(storage, 'b');
    expect(other.action('s')).toBeUndefined();
    const restored = new OutboxService();
    restored.attach(storage, 'a');
    expect(restored.action('s')).toEqual({ kind: 'archive', seq: 7 });
    restored.cancelAction('s');
    expect(restored.action('s')).toBeUndefined();
});

it('keeps an offline release tied to its original owner epoch and clears it on session deletion', () => {
    const disk = new Map<string,string>();
    const storage = {getString:(key:string)=>disk.get(key), set:(key:string,value:string)=>disk.set(key,value), delete:(key:string)=>disk.delete(key)};
    const box = new OutboxService();
    box.attach(storage, 'one');
    box.deferRelease('s', 7, 3);
    box.attach(storage, 'one');
    expect(box.action('s')).toEqual({kind:'release',seq:7,expectedEpoch:3});
    box.clearSession('s');
    box.attach(storage, 'one');
    expect(box.action('s')).toBeUndefined();
});
