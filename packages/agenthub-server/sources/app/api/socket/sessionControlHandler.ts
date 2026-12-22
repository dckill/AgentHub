import {
    SessionControlClaimRequestSchema,
    SessionControlGetRequestSchema,
    SessionControlReleaseRequestSchema,
} from '@artsum/agenthub-wire';
import { Socket } from 'socket.io';
import { eventRouter, buildSessionControlEphemeral } from '@/app/events/eventRouter';
import { claimSessionControl, getSessionControl, releaseSessionControl } from '@/app/session/sessionControl';

function invalidResponse(sessionId = 'invalid') {
    return {
        result: 'invalid' as const,
        sessionId,
        activeDeviceId: null,
        activeDeviceAt: null,
        controlEpoch: 0,
    };
}

export function sessionControlHandler(userId: string, socket: Socket, deviceId?: string, onOccupied?: (accountId: string) => void) {
    function handle(event: string, action: (data: unknown, reply: (value: unknown) => void) => Promise<void>) {
        socket.on(event, async (data: unknown, ack: unknown) => {
            if (typeof ack !== 'function') return;
            let replied = false;
            const reply = (value: unknown) => {
                if (replied) return;
                replied = true;
                ack(value);
            };
            try {
                await action(data, reply);
            } catch {
                console.warn('[session-control] Failed to process', event);
                reply(invalidResponse());
            }
        });
    }

    handle('session-control-get', async (data, callback) => {
        const parsed = SessionControlGetRequestSchema.safeParse(data);
        const role = socket.data?.clientType ?? 'user-scoped';
        if (!parsed.success || (role !== 'user-scoped'
            && (role !== 'session-scoped' || parsed.data.sessionId !== socket.data?.sessionId))) {
            callback(invalidResponse());
            return;
        }
        const state = await getSessionControl(userId, parsed.data.sessionId);
        callback({
            result: state.result === 'not-found' ? 'not-found' : 'state',
            sessionId: state.sessionId,
            activeDeviceId: state.activeDeviceId,
            activeDeviceAt: state.activeDeviceAt,
            controlEpoch: state.controlEpoch,
            ...(role === 'session-scoped' ? {runnerEpoch:state.runnerEpoch} : {}),
        });
    });

    handle('session-control-claim', async (data, callback) => {
        const parsed = SessionControlClaimRequestSchema.safeParse(data);
        if ((socket.data?.clientType ?? 'user-scoped') !== 'user-scoped' || !parsed.success || !deviceId || parsed.data.deviceId !== deviceId) {
            callback(invalidResponse(parsed.success ? parsed.data.sessionId : undefined));
            return;
        }
        const response = await claimSessionControl(userId, parsed.data.sessionId, deviceId);
        callback(response);
        if (response.result === 'occupied') onOccupied?.(userId);
        if (response.result === 'granted') {
            eventRouter.emitEphemeral({
                userId,
                payload: buildSessionControlEphemeral(response),
                recipientFilter: { type: 'all-interested-in-session', sessionId: response.sessionId },
            });
        }
    });

    handle('session-control-release', async (data, callback) => {
        const parsed = SessionControlReleaseRequestSchema.safeParse(data);
        if ((socket.data?.clientType ?? 'user-scoped') !== 'user-scoped' || !parsed.success || !deviceId || parsed.data.deviceId !== deviceId) {
            callback(invalidResponse(parsed.success ? parsed.data.sessionId : undefined));
            return;
        }
        const response = await releaseSessionControl(userId, parsed.data.sessionId, deviceId, Date.now(), parsed.data.expectedEpoch);
        callback(response);
        if (response.result === 'released') {
            eventRouter.emitEphemeral({
                userId,
                payload: buildSessionControlEphemeral(response),
                recipientFilter: { type: 'all-interested-in-session', sessionId: response.sessionId },
            });
        }
    });
}
