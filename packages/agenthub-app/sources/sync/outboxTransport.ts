import type { AuthCredentials } from '@/auth/tokenStorage';
import { HttpStatusError } from '@/utils/time';
import type { AccountLifecycle } from './accountLifecycle';
import { httpClient } from './authenticatedHttpClient';
import type { OutboxMessage, OutboxService } from './outboxService';
import { ensureSendControl } from './sendControlLifecycle';
import { claimSessionControl, getSessionControl } from './sessionControlApi';
import { sessionControlStore } from './sessionControlStore';

export async function postOutboxMessages({
    credentials,
    sessionId,
    messages,
    signal,
    generation,
    accountLifecycle,
    outbox,
}: {
    credentials: AuthCredentials;
    sessionId: string;
    messages: OutboxMessage[];
    signal: AbortSignal;
    generation: number;
    accountLifecycle: AccountLifecycle;
    outbox: OutboxService;
}) {
    const assertActive = () => {
        accountLifecycle.assertCurrent(generation);
        if (signal.aborted) throw new DOMException('Send cancelled', 'AbortError');
    };
    try {
        assertActive();
        const control = sessionControlStore.getState();
        if (control.get(sessionId).mode !== 'controller') {
            const latest = await getSessionControl(sessionId);
            assertActive();
            control.apply(latest);
            await ensureSendControl({
                initial: control.get(sessionId),
                getCurrent: () => control.get(sessionId),
                getRemoteState: () => getSessionControl(sessionId),
                claimRemote: () => claimSessionControl(sessionId),
                apply: (state) => control.apply(state),
                isCurrent: () => !signal.aborted && accountLifecycle.isCurrent(generation),
            });
            assertActive();
        }
        if (control.get(sessionId).mode !== 'controller') {
            throw new HttpStatusError(403, 'Session controlled by another device');
        }
        const response = await httpClient.request<{ messages: Array<{ seq: number; localId: string }> }>(
            credentials,
            `/v3/sessions/${sessionId}/messages`,
            {
                method: 'POST',
                body: {
                    messages: messages.map((message) => ({
                        localId: message.localId,
                        content: message.content,
                    })),
                },
                signal,
            },
        );
        return response.data;
    } catch (error) {
        if (accountLifecycle.isCurrent(generation) && !signal.aborted) {
            const blocked =
                error instanceof HttpStatusError && [400, 401, 403, 404, 409, 413, 422].includes(error.status);
            outbox.markError(sessionId, blocked ? 'blocked' : 'retry');
        }
        throw error;
    }
}
