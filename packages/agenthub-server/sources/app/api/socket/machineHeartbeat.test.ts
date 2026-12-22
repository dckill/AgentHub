import { beforeEach, expect, it, vi } from 'vitest';
import type { Socket } from 'socket.io';
import { machineUpdateHandler } from './machineUpdateHandler';

const mocks = vi.hoisted(() => ({
    isMachineValid: vi.fn(async () => true),
    queueMachineUpdate: vi.fn(() => true),
    emitEphemeral: vi.fn(),
}));
vi.mock('@/app/presence/sessionCache', () => ({ activityCache: mocks }));
vi.mock('@/app/events/eventRouter', () => ({ eventRouter: mocks, buildMachineActivityEphemeral: vi.fn() }));
vi.mock('@/app/monitoring/metrics2', () => ({
    getMetricsLabelsFromSocket: () => ({}),
    machineAliveEventsCounter: { inc: vi.fn() },
    websocketEventsCounter: { inc: vi.fn() },
}));
vi.mock('@/storage/db', () => ({ db: {} }));
vi.mock('@/storage/seq', () => ({}));
vi.mock('@/utils/log', () => ({ log: vi.fn() }));
beforeEach(() => vi.clearAllMocks());

function heartbeat(clientType: string) {
    let handle!: (data: { machineId: string; time: number }) => Promise<void>;
    machineUpdateHandler('user', {
        data: { clientType, machineId: 'm' },
        on: (event: string, handler: typeof handle) => { if (event === 'machine-alive') handle = handler; },
    } as unknown as Socket);
    return handle;
}

it('only accepts heartbeats for the connected daemon', async () => {
    await heartbeat('user-scoped')({ machineId: 'm', time: Date.now() });
    await heartbeat('machine-scoped')({ machineId: 'other', time: Date.now() });
    expect(mocks.isMachineValid).not.toHaveBeenCalled();
    await heartbeat('machine-scoped')({ machineId: 'm', time: Date.now() });
    expect(mocks.emitEphemeral).toHaveBeenCalledOnce();
});

it.each([
    ['user-scoped', 'machine-update-state', 'm'],
    ['session-scoped', 'machine-update-state', 'm'],
    ['machine-scoped', 'machine-update-state', 'another'],
    ['session-scoped', 'machine-update-metadata', 'm'],
    ['machine-scoped', 'machine-update-metadata', 'another'],
])('rejects an unrelated %s writing %s to %s', async (clientType, event, machineId) => {
    const handlers: Record<string, Function> = {};
    machineUpdateHandler('user', {
        data: { clientType, machineId: 'm' },
        on: (name: string, fn: Function) => { handlers[name] = fn; },
    } as unknown as Socket);
    const ack = vi.fn();
    await handlers[event]({ machineId, metadata: 'cipher', daemonState: 'cipher', expectedVersion: 1 }, ack);
    expect(ack).toHaveBeenCalledWith({ result: 'error', message: 'Machine scope mismatch' });
});
