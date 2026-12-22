import { describe, expect, it, vi } from 'vitest';
import { shutdownAccount, type ShutdownAccountOptions } from './syncShutdownLifecycle';
import { OutboxService } from './outboxService';
import { buildActivitySessionUpdates } from './activityUpdateFlush';
import { buildMachineActivityProjection } from './machineActivityProjection';
import { ActivityUpdateAccumulator } from './reducer/activityUpdateAccumulator';
import type { Machine, Session } from './storageTypes';
import { RecoverableInitializationGate } from './initializationGate';

vi.mock('@/modal/ModalManager', () => ({ Modal: { hideAll: vi.fn() } }));
vi.mock('./deviceIdentity', () => ({ getOrCreateDeviceId: () => 'this-device' }));
import { sessionControlStore } from './sessionControlStore';

describe('account boundaries', () => {
    it('continues teardown after independent failures and reports both errors', async () => {
        const events: string[] = [];
        const errors = [new Error('notification'), new Error('disk')];
        const options = new Proxy({} as ShutdownAccountOptions, {
            get: (_, key: string) => () => {
                events.push(key);
                if (key === 'stopBackgroundWatchdog') return Promise.reject(errors[0]);
                if (key === 'resetPendingSettings') throw errors[1];
            },
        });
        sessionControlStore
            .getState()
            .apply({ sessionId: 'same', activeDeviceId: 'this-device', controlEpoch: 10, activeDeviceAt: 1 });
        const result = await shutdownAccount(options).catch((error) => error);
        expect(sessionControlStore.getState().get('same').mode).toBe('unknown');
        expect(events).toContain('clearEncryptionCache');
        expect(events).toContain('resetSocket');
        expect(events.at(-1)).toBe('clearCredentials');
        expect(result.errors).toEqual(errors);
    });

    it('does not finish reset before rollback of the previous generation', async () => {
        const gate = new RecoverableInitializationGate();
        const events: string[] = [];
        let release!: () => void;
        const wait = new Promise<void>((resolve) => {
            release = resolve;
        });
        const attempt = gate
            .run(
                async () => {
                    throw new Error('offline');
                },
                async () => {
                    await wait;
                    events.push('rollback');
                },
            )
            .catch(() => undefined);
        const reset = gate.reset(() => {
            events.push('cleanup');
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
        release();
        await Promise.all([attempt, reset]);
        expect(events).toEqual(['cleanup', 'rollback', 'cleanup']);
    });

    it('cancels the outgoing send and publishes the restored queue in a single snapshot', () => {
        const box = new OutboxService();
        const disk = new Map<string, string>();
        const storage = {
            getString: (key: string) => disk.get(key),
            set: (key: string, value: string) => disk.set(key, value),
            delete: (key: string) => disk.delete(key),
        };
        box.attach(storage, 'next');
        box.enqueue('s', { localId: 'restored', content: 'cipher' });
        box.attach(storage, 'old');
        const controller = box.startSend('s');
        const snapshots: string[][] = [];
        box.subscribe(() => snapshots.push(box.snapshot('s').ids));
        box.attach(storage, 'next');
        expect(snapshots).toEqual([['restored']]);
        expect(controller.signal.aborted).toBe(true);
        expect(box.snapshot('s').state).toBe('queued');
    });
});

describe('late activity after offline or archive', () => {
    const activity = { type: 'activity', id: 's', active: true, thinking: true, activeAt: 100 } as const;
    it('ignores a heartbeat older than the applied state', () => {
        const session = { id: 's', active: false, activeAt: 101, thinking: false } as Session;
        expect(buildActivitySessionUpdates(new Map([['s', activity]]), { s: session })).toEqual([]);
    });
    it('does not roll a machine back to online', () => {
        const machine = { id: 'm', active: false, activeAt: 101 } as Machine;
        expect(buildMachineActivityProjection(machine, { id: 'm', active: true, activeAt: 100 })).toBe(machine);
    });
    it('does not overwrite a newer pending update during debounce', () => {
        const seen: number[] = [];
        const queue = new ActivityUpdateAccumulator((batch) => seen.push(batch.get('s')!.activeAt));
        queue.addUpdate(activity);
        queue.addUpdate({ ...activity, activeAt: 120 });
        queue.addUpdate({ ...activity, activeAt: 110, active: false });
        queue.flush();
        expect(seen).toEqual([100, 120]);
        queue.addUpdate({ ...activity, activeAt: 130, active: false });
        expect(seen).toEqual([100, 120, 130]);
    });
});

it('waits for teardown before starting the next account even when the previous one was ready', async () => {
    const gate = new RecoverableInitializationGate();
    await gate.run(async () => {}, vi.fn());
    let finish!: () => void;
    const wait = new Promise<void>((resolve) => {
        finish = resolve;
    });
    const cleanup = gate.reset(() => wait);
    const start = vi.fn(async () => {});
    const newAccount = gate.run(start, vi.fn());
    expect(start).not.toHaveBeenCalled();
    finish();
    await Promise.all([cleanup, newAccount]);
    expect(start).toHaveBeenCalledTimes(1);
    expect(gate.state).toBe('ready');
});

it('detaches delayed actions even when deleting the encrypted queue from disk fails', () => {
    const queue = new OutboxService();
    const disk = {
        getString: () => undefined,
        set: vi.fn(),
        delete: vi.fn().mockImplementationOnce(() => {
            throw new Error('storage error');
        }),
    };
    queue.attach(disk, 'old');
    queue.deferAction('s', 'delete', 2);
    expect(() => queue.failAll(true)).toThrow('storage error');
    expect(queue.action('s')).toBeUndefined();
    expect(disk.delete).toHaveBeenCalledWith('encrypted-outbox-v1:old:actions');
    disk.set.mockClear();
    queue.enqueue('s', { localId: 'a', content: 'cipher' });
    expect(disk.set).not.toHaveBeenCalled();
});
