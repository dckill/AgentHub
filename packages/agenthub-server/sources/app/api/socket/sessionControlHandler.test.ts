import { beforeEach, describe, expect, it, vi } from 'vitest';

const { eventRouter, claimSessionControl, getSessionControl, releaseSessionControl } = vi.hoisted(() => ({
    eventRouter: { emitEphemeral: vi.fn() },
    claimSessionControl: vi.fn(),
    getSessionControl: vi.fn(),
    releaseSessionControl: vi.fn(),
}));

vi.mock('@/app/events/eventRouter', () => ({
    eventRouter,
    buildSessionControlEphemeral: (state: any) => ({
        type: 'session-control',
        controlEpoch: state.controlEpoch,
        sessionId: state.sessionId,
        activeDeviceId: state.activeDeviceId,
        activeDeviceAt: state.activeDeviceAt,
    }),
}));
vi.mock('@/app/session/sessionControl', () => ({
    claimSessionControl,
    getSessionControl,
    releaseSessionControl,
}));

import { SessionControlResponseSchema } from '@artsum/agenthub-wire';
import { sessionControlHandler } from './sessionControlHandler';

describe('session control socket handler', () => {
    beforeEach(() => vi.clearAllMocks());

    it('returns a schema-valid invalid response for malformed input', async () => {
        const handlers: Record<string, Function> = {};
        const socket = { on: vi.fn((event: string, handler: Function) => { handlers[event] = handler; }) };
        sessionControlHandler('u1', socket as any, 'device-a');

        const callback = vi.fn();
        await handlers['session-control-claim']({ sessionId: '' }, callback);

        expect(SessionControlResponseSchema.parse(callback.mock.calls[0][0])).toMatchObject({ result: 'invalid' });
    });

    it('does not accept a claim for a different handshake device', async () => {
        const handlers: Record<string, Function> = {};
        const socket = { on: vi.fn((event: string, handler: Function) => { handlers[event] = handler; }) };
        sessionControlHandler('u1', socket as any, 'device-a');

        const callback = vi.fn();
        await handlers['session-control-claim']({ sessionId: 's1', deviceId: 'device-b' }, callback);

        expect(callback).toHaveBeenCalledWith(expect.objectContaining({ result: 'invalid' }));
        expect(claimSessionControl).not.toHaveBeenCalled();
    });

    it('broadcasts a schema-valid session control event to session observers after a successful claim', async () => {
        const handlers: Record<string, Function> = {};
        const socket = { on: vi.fn((event: string, handler: Function) => { handlers[event] = handler; }) };
        sessionControlHandler('u1', socket as any, 'device-a');
        claimSessionControl.mockResolvedValue({
            result: 'granted',
            sessionId: 's1',
            activeDeviceId: 'device-a',
            activeDeviceAt: 123,
            controlEpoch: 4,
        });

        const callback = vi.fn();
        await handlers['session-control-claim']({ sessionId: 's1', deviceId: 'device-a' }, callback);

        expect(SessionControlResponseSchema.parse(callback.mock.calls[0][0])).toMatchObject({
            result: 'granted',
            sessionId: 's1',
            activeDeviceId: 'device-a',
        });
        expect(eventRouter.emitEphemeral).toHaveBeenCalledWith({
            userId: 'u1',
            payload: {
                type: 'session-control',
                sessionId: 's1',
                activeDeviceId: 'device-a',
                activeDeviceAt: 123,
            controlEpoch: 4,
            },
            recipientFilter: { type: 'all-interested-in-session', sessionId: 's1' },
        });
    });
});


it('exposes snapshots only to the matching runner and never lets runners claim/release', async () => {
    const handlers: Record<string, Function> = {};
    const socket = { data: { clientType: 'session-scoped', sessionId: 'own' }, on: vi.fn((event, handler) => { handlers[event] = handler; }) };
    sessionControlHandler('u1', socket as any, 'device-a');
    getSessionControl.mockResolvedValue({ result: 'state', sessionId: 'own', activeDeviceId: 'device-a', activeDeviceAt: 10, controlEpoch: 3 });
    const callback = vi.fn();
    await handlers['session-control-get']({ sessionId: 'own' }, callback);
    expect(callback).toHaveBeenLastCalledWith(expect.objectContaining({ controlEpoch: 3 }));
    getSessionControl.mockClear();
    await handlers['session-control-get']({ sessionId: 'other' }, callback);
    expect(getSessionControl).not.toHaveBeenCalled();
    claimSessionControl.mockClear(); releaseSessionControl.mockClear();
    for (const action of ['claim', 'release']) await handlers[`session-control-${action}`]({ sessionId: 'own', deviceId: 'device-a' }, callback);
    expect(claimSessionControl).not.toHaveBeenCalled();
    expect(releaseSessionControl).not.toHaveBeenCalled();
});

it('forwards the expected epoch for a matching socket device', async () => {
    const handlers: Record<string, Function> = {};
    const socket = { on: (event: string, handler: Function) => { handlers[event] = handler; } };
    sessionControlHandler('u1', socket as any, 'a');
    releaseSessionControl.mockResolvedValueOnce({result:'occupied'});
    await handlers['session-control-release']({sessionId:'s',deviceId:'a',expectedEpoch:42}, vi.fn());
    expect(releaseSessionControl).toHaveBeenCalledWith('u1','s','a',expect.any(Number),42);
});

it('ignores claims missing an acknowledgement and contains storage errors', async () => {
    vi.clearAllMocks();
    const handlers: Record<string, Function> = {};
    sessionControlHandler('u', { on: (name: string, fn: Function) => { handlers[name] = fn; } } as any, 'a');
    const data = { sessionId: 's', deviceId: 'a' };
    await handlers['session-control-claim'](data);
    expect(claimSessionControl).not.toHaveBeenCalled();
    claimSessionControl.mockRejectedValueOnce(new Error('unavailable'));
    const ack = vi.fn();
    await handlers['session-control-claim'](data, ack);
    expect(ack).toHaveBeenCalledOnce();
    expect(ack).toHaveBeenCalledWith(expect.objectContaining({ result: 'invalid' }));
});
