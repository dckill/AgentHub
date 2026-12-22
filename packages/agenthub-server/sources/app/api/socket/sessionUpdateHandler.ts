import { notifySessionInvalidation } from '@/app/presence/sessionInvalidation';
import type { SessionMetadataWrite } from '@artsum/agenthub-wire';
import { getMetricsLabelsFromSocket, sessionAliveEventsCounter, websocketEventsCounter } from "@/app/monitoring/metrics2";
import { activityCache } from "@/app/presence/sessionCache";
import { buildNewMessageUpdate, buildSessionActivityEphemeral, buildUpdateSessionUpdate, ClientConnection, eventRouter } from "@/app/events/eventRouter";
import { db } from "@/storage/db";
import { appendEncryptedSessionMessages } from "@/app/session/messageAppend";
import { allocateUserSeq } from "@/storage/seq";
import { AsyncLock } from "@/utils/lock";
import { log } from "@/utils/log";
import { randomKeyNaked } from "@/utils/randomKeyNaked";
import { Socket } from "socket.io";
import { canControlSession } from "@/app/session/sessionControl";
import { isUserAppState } from '@/app/presence/appStatePresence';

async function canWriteSession(userId: string, connection: ClientConnection, sessionId: string): Promise<boolean> {
    if (connection.connectionType === 'session-scoped') return connection.sessionId === sessionId;
    // Daemon/session-scoped connections own the agent-side writes. Active Device
    // only arbitrates user-scoped App control actions.
    if (connection.connectionType !== 'user-scoped') {
        return true;
    }
    return canControlSession(userId, sessionId, connection.deviceId);
}

// A controller can change while an asynchronous permission check is in flight.
// Fence user edits against the ownership generation read with the session.
function controlFence(connection: ClientConnection, session: { controlEpoch: number; runnerEpoch?: number }) {
    if (connection.connectionType === "session-scoped") return { runnerEpoch: session.runnerEpoch ?? 0 };
    return connection.connectionType === 'user-scoped' ? { controlEpoch: session.controlEpoch } : {};
}

export function sessionUpdateHandler(userId: string, socket: Socket, connection: ClientConnection) {
    const labels = getMetricsLabelsFromSocket(socket);
    socket.on('app-state', (data: unknown) => {
        if (connection.connectionType !== 'user-scoped') return;
        const state = (data as { state?: unknown } | null)?.state;
        if (!isUserAppState(state)) return;
        socket.data.appState = state;
        socket.data.appStateAt = Date.now();
    });
    socket.on('update-metadata', async (data: SessionMetadataWrite, callback: (response: any) => void) => {
        try {
            const { sid, metadata, expectedVersion } = data;

            // Validate input
            if (!sid || typeof metadata !== 'string' || typeof expectedVersion !== 'number') {
                if (callback) {
                    callback({ result: 'error' });
                }
                return;
            }

            // Resolve session
            const session = await db.session.findUnique({
                where: { id: sid, accountId: userId }
            });
            if (!session) {
                callback({ result: 'error' });
                return null;
            }

            if (!await canWriteSession(userId, connection, sid)) {
                callback({ result: 'control-denied' });
                return;
            }

            if (connection.connectionType === 'session-scoped' && data.resume === true &&
                (!Number.isSafeInteger(data.runnerEpoch) || data.runnerEpoch! < 0)) {
                callback({ result: 'stale-runner' });
                return;
            }
            if (connection.connectionType === 'session-scoped' && (data.runnerEpoch ?? 0) !== (session.runnerEpoch ?? 0)) {
                // Identical ciphertext identifies the one committed resume if its ACK was lost.
                if (data.resume === true && (data.runnerEpoch ?? 0) + 1 === session.runnerEpoch &&
                    session.metadata === metadata && session.metadataVersion === expectedVersion + 1 && session.active) {
                    callback({ result: 'success', version: session.metadataVersion, metadata, runnerEpoch: session.runnerEpoch });
                } else callback({ result: 'stale-runner' });
                return;
            }

            // Check version
            if (session.metadataVersion !== expectedVersion) {
                callback({ result: 'version-mismatch', version: session.metadataVersion, metadata: session.metadata });
                return null;
            }

            const resume = data.resume === true && connection.connectionType === 'session-scoped';
            const resumedAt = new Date();
            // Reactivation and the version check must be one write. A stale
            // resume or an ordinary title edit cannot reopen an archived row.
            const { count } = await db.session.updateMany({
                where: { id: sid, accountId: userId, ...controlFence(connection, session), metadataVersion: expectedVersion },
                data: {
                    metadata: metadata,
                    metadataVersion: expectedVersion + 1,
                    ...(resume ? { runnerEpoch: { increment: 1 }, active: true, thinking: false, lastActiveAt: resumedAt, thinkingAt: resumedAt } : {}),
                }
            });
            if (count === 0) {
                const latest = await db.session.findUnique({
                    where: { id: sid, accountId: userId },
                    select: { controlEpoch: true, metadataVersion: true, metadata: true },
                });
                if (!latest) callback({ result: 'error' });
                else if (connection.connectionType === 'user-scoped' && latest.controlEpoch !== session.controlEpoch) {
                    callback({ result: 'control-denied' });
                } else {
                    callback({ result: 'version-mismatch', version: latest.metadataVersion, metadata: latest.metadata });
                }
                return null;
            }

            if (resume) {
                activityCache.invalidateSession(sid, userId);
                activityCache.resumeSessionUpdates(sid);
                notifySessionInvalidation(sid, userId);
                eventRouter.emitEphemeral({
                    userId,
                    payload: buildSessionActivityEphemeral(sid, true, resumedAt.getTime(), false),
                    recipientFilter: { type: 'user-scoped-only' },
                });
            }

            // Generate session metadata update
            const updSeq = await allocateUserSeq(userId);
            const metadataUpdate = {
                value: metadata,
                version: expectedVersion + 1
            };
            const updatePayload = buildUpdateSessionUpdate(sid, updSeq, randomKeyNaked(12), metadataUpdate);
            eventRouter.emitUpdate({
                userId,
                payload: updatePayload,
                recipientFilter: { type: 'all-interested-in-session', sessionId: sid }
            });

            // Send success response with new version via callback
            callback({ result: 'success', version: expectedVersion + 1, metadata: metadata, ...(resume ? { runnerEpoch: (session.runnerEpoch ?? 0) + 1 } : {}) });
        } catch (error) {
            log({ module: 'websocket', level: 'error' }, `Error in update-metadata: ${error}`);
            if (callback) {
                callback({ result: 'error' });
            }
        }
    });

    socket.on('update-state', async (data: any, callback: (response: any) => void) => {
        try {
            const { sid, agentState, expectedVersion } = data;

            // Validate input
            if (!sid || (typeof agentState !== 'string' && agentState !== null) || typeof expectedVersion !== 'number') {
                if (callback) {
                    callback({ result: 'error' });
                }
                return;
            }

            // Resolve session
            const session = await db.session.findUnique({
                where: {
                    id: sid,
                    accountId: userId
                }
            });
            if (!session) {
                callback({ result: 'error' });
                return null;
            }

            if (!await canWriteSession(userId, connection, sid)) {
                callback({ result: 'control-denied' });
                return null;
            }

            if (connection.connectionType === 'session-scoped' && (data.runnerEpoch ?? 0) !== (session.runnerEpoch ?? 0)) {
                callback({result:'stale-runner'});
                return;
            }

            // Check version
            if (session.agentStateVersion !== expectedVersion) {
                callback({ result: 'version-mismatch', version: session.agentStateVersion, agentState: session.agentState });
                return null;
            }

            // Update agent state
            const { count } = await db.session.updateMany({
                where: { id: sid, accountId: userId, ...controlFence(connection, session), agentStateVersion: expectedVersion },
                data: {
                    agentState: agentState,
                    agentStateVersion: expectedVersion + 1
                }
            });
            if (count === 0) {
                const latest = await db.session.findUnique({
                    where: { id: sid, accountId: userId },
                    select: { controlEpoch: true, agentStateVersion: true, agentState: true },
                });
                if (!latest) callback({ result: 'error' });
                else if (connection.connectionType === 'user-scoped' && latest.controlEpoch !== session.controlEpoch) {
                    callback({ result: 'control-denied' });
                } else {
                    callback({ result: 'version-mismatch', version: latest.agentStateVersion, agentState: latest.agentState });
                }
                return null;
            }

            // Generate session agent state update
            const updSeq = await allocateUserSeq(userId);
            const agentStateUpdate = {
                value: agentState,
                version: expectedVersion + 1
            };
            const updatePayload = buildUpdateSessionUpdate(sid, updSeq, randomKeyNaked(12), undefined, agentStateUpdate);
            eventRouter.emitUpdate({
                userId,
                payload: updatePayload,
                recipientFilter: { type: 'all-interested-in-session', sessionId: sid }
            });

            // Send success response with new version via callback
            callback({ result: 'success', version: expectedVersion + 1, agentState: agentState });
        } catch (error) {
            log({ module: 'websocket', level: 'error' }, `Error in update-state: ${error}`);
            if (callback) {
                callback({ result: 'error' });
            }
        }
    });
    socket.on('session-alive', async (data: {
        sid: string;
        runnerEpoch?: number;
        time: number;
        thinking?: boolean;
    }) => {
        try {
            // Track metrics
            websocketEventsCounter.inc({ event_type: 'session-alive', ...labels });
            sessionAliveEventsCounter.inc();

            // Basic validation
            if (!data || !Number.isFinite(data.time) || !data.sid) {
                return;
            }
            if (data.thinking !== undefined && typeof data.thinking !== 'boolean') {
                return;
            }

            // Heartbeats update the persisted thinking/active projection. An
            // observer device must remain read-only, otherwise it could
            // overwrite the controller's runner state without sending a
            // message or invoking another mutating RPC.
            if (!await canWriteSession(userId, connection, data.sid)) {
                return;
            }

            let t = data.time;
            if (t > Date.now()) {
                t = Date.now();
            }
            if (t < Date.now() - 1000 * 60 * 10) {
                return;
            }

            const { sid, thinking = false } = data;

            // Check session validity using cache
            const isValid = await activityCache.isSessionValid(
                sid, userId, connection.connectionType === 'session-scoped' ? t : undefined, () => !socket.disconnected,
                connection.connectionType === 'session-scoped' ? data.runnerEpoch ?? 0 : undefined,
            );
            if (!isValid || socket.disconnected) {
                return;
            }

            // Queue database update (will only update if time difference is significant)
            if (!activityCache.queueSessionUpdate(sid, t, thinking)) return;

            // Emit session activity update
            const sessionActivity = buildSessionActivityEphemeral(sid, true, t, thinking);
            eventRouter.emitEphemeral({
                userId,
                payload: sessionActivity,
                recipientFilter: { type: 'user-scoped-only' }
            });
        } catch (error) {
            log({ module: 'websocket', level: 'error' }, `Error in session-alive: ${error}`);
        }
    });

    const receiveMessageLock = new AsyncLock();
    socket.on('message', async (data: any) => {
        await receiveMessageLock.inLock(async () => {
            try {
                websocketEventsCounter.inc({ event_type: 'message', ...labels });
                const { sid, message, localId } = data ?? {};
                if (typeof sid !== 'string' || typeof message !== 'string') {
                    return;
                }
                if (connection.connectionType === 'session-scoped' && connection.sessionId !== sid) {
                    log({ module: 'websocket', level: 'warn' }, `Rejected cross-session message from socket ${socket.id}: connectionSessionId=${connection.sessionId}, requestedSessionId=${sid}`);
                    return;
                }

                if (!await canWriteSession(userId, connection, sid)) {
                    socket.emit('session-control-denied', { sessionId: sid });
                    return;
                }

                log({ module: 'websocket' }, `Received message from socket ${socket.id}: sessionId=${sid}, messageLength=${message.length} bytes, connectionType=${connection.connectionType}, connectionSessionId=${connection.connectionType === 'session-scoped' ? connection.sessionId : 'N/A'}`);

                const result = await appendEncryptedSessionMessages(userId, sid, [{
                    content: message,
                    localId: typeof localId === 'string' ? localId : null
                }], connection.connectionType === 'session-scoped' ? data.runnerEpoch ?? 0 : undefined);

                for (const msg of result.createdMessages) {
                    if (!msg.updateSeq) {
                        continue;
                    }
                    const updatePayload = buildNewMessageUpdate(msg, sid, msg.updateSeq, randomKeyNaked(12));
                    eventRouter.emitUpdate({
                        userId,
                        payload: updatePayload,
                        recipientFilter: { type: 'all-interested-in-session', sessionId: sid },
                        skipSenderConnection: connection
                    });
                }
            } catch (error) {
                log({ module: 'websocket', level: 'error' }, `Error in message handler: ${error}`);
            }
        });
    });

    socket.on('session-end', async (data: {
        sid: string;
        runnerEpoch?: number;
        time: number;
    }, callback?: (response: { result: 'success' | 'error' | 'control-denied' }) => void) => {
        try {
            const { sid, time } = data;
            let t = time;
            if (!Number.isFinite(t) || typeof sid !== 'string' || !sid) {
                callback?.({ result: 'error' });
                return;
            }
            if (t > Date.now()) {
                t = Date.now();
            }
            if (t < Date.now() - 1000 * 60 * 10) { // Ignore if time is in the past 10 minutes
                callback?.({ result: 'error' });
                return;
            }

            // Resolve session
            const session = await db.session.findUnique({
                where: { id: sid, accountId: userId }
            });
            if (!session) {
                callback?.({ result: 'error' });
                return;
            }

            if (!await canWriteSession(userId, connection, sid)) {
                callback?.({ result: 'control-denied' });
                return;
            }

            if (connection.connectionType === 'session-scoped' && (data.runnerEpoch ?? 0) !== (session.runnerEpoch ?? 0)) {
                callback?.({result:'success'});
                return;
            }

            // Delayed journal replay may belong to an earlier runner. Acknowledge
            // superseded ends so they cannot be replayed indefinitely.
            if (session.lastActiveAt.getTime() > t || activityCache.hasRecentSessionHeartbeat(sid, t)) {
                callback?.({ result: 'success' });
                return;
            }
            activityCache.clearSessionUpdates(sid);
            let committed = false;
            try {
                const result = await db.session.updateMany({
                    where: { id: sid, accountId: userId, ...controlFence(connection, session), lastActiveAt: { lte: new Date(t) } },
                    data: { runnerEpoch: { increment: 1 }, lastActiveAt: new Date(t), active: false, thinking: false, thinkingAt: new Date(t) }
                });
                committed = result.count > 0;
            } finally {
                if (!committed) activityCache.resumeSessionUpdates(sid);
            }
            if (!committed) {
                if (connection.connectionType === 'user-scoped') {
                    const latest = await db.session.findUnique({
                        where: { id: sid, accountId: userId }, select: { controlEpoch: true },
                    });
                    if (latest?.controlEpoch !== session.controlEpoch) {
                        callback?.({ result: 'control-denied' });
                        return;
                    }
                }
                callback?.({ result: 'success' });
                return;
            }
            notifySessionInvalidation(sid, userId);
            // Emit session activity update
            const sessionActivity = buildSessionActivityEphemeral(sid, false, t, false);
            eventRouter.emitEphemeral({
                userId,
                payload: sessionActivity,
                recipientFilter: { type: 'user-scoped-only' }
            });
            callback?.({ result: 'success' });
        } catch (error) {
            log({ module: 'websocket', level: 'error' }, `Error in session-end: ${error}`);
            callback?.({ result: 'error' });
        }
    });

}
