import { beforeEach, expect, it, vi } from 'vitest';
import { AccountLifecycle } from './accountLifecycle';
import { OutboxService } from './outboxService';
import { postOutboxMessages } from './outboxTransport';
import { sessionControlStore } from './sessionControlStore';
const api = vi.hoisted(() => ({ get: vi.fn(), claim: vi.fn(), post: vi.fn() }));
vi.mock('./deviceIdentity', () => ({ getOrCreateDeviceId: () => 'local' }));
vi.mock('./sessionControlApi', () => ({ getSessionControl: api.get, claimSessionControl: api.claim }));
vi.mock('./authenticatedHttpClient', () => ({ httpClient: { request: api.post } }));

function fixture() {
    const accountLifecycle = new AccountLifecycle();
    const generation = accountLifecycle.begin();
    const outbox = new OutboxService();
    const messages = [{ localId: 'l', content: 'encrypted', groupId: 'group' }];
    outbox.enqueueGroup('s', messages);
    const controller = new AbortController();
    const send = () =>
        postOutboxMessages({
            credentials: { token: 't', secret: 's' },
            generation,
            accountLifecycle,
            outbox,
            sessionId: 's',
            messages,
            signal: controller.signal,
        });
    return { accountLifecycle, outbox, send, controller };
}
beforeEach(() => {
    vi.resetAllMocks();
    sessionControlStore.getState().clear();
});
it('reclaims an unowned session after cold start before posting just the wire fields', async () => {
    const { send } = fixture();
    api.get.mockResolvedValue({ sessionId: 's', activeDeviceId: null, controlEpoch: 1 });
    api.claim.mockResolvedValue({ sessionId: 's', activeDeviceId: 'local', controlEpoch: 2 });
    api.post.mockResolvedValue({ data: { messages: [{ localId: 'l', seq: 1 }] } });
    expect(await send()).toEqual({ messages: [{ localId: 'l', seq: 1 }] });
    expect(api.claim).toHaveBeenCalledOnce();
    expect(api.post.mock.calls[0][2].body).toEqual({ messages: [{ localId: 'l', content: 'encrypted' }] });
});
it('blocks observer sends without attempting a takeover', async () => {
    const { send, outbox } = fixture();
    api.get.mockResolvedValue({ sessionId: 's', activeDeviceId: 'other', controlEpoch: 7 });
    await expect(send()).rejects.toMatchObject({ status: 403 });
    expect(outbox.snapshot('s').state).toBe('blocked');
    expect(api.claim).not.toHaveBeenCalled();
    expect(api.post).not.toHaveBeenCalled();
});
it('drops a delayed control response after logout', async () => {
    const { send, outbox, accountLifecycle } = fixture();
    api.get.mockImplementation(async () => {
        accountLifecycle.end();
        return { sessionId: 's', activeDeviceId: 'local', controlEpoch: 3 };
    });
    await expect(send()).rejects.toMatchObject({ name: 'AbortError' });
    expect(api.post).not.toHaveBeenCalled();
    expect(outbox.snapshot('s').state).toBe('queued');
});
it('does not dispatch an already-cancelled send even if control was cached', async () => {
    const { send, controller } = fixture();
    sessionControlStore
        .getState()
        .apply({ sessionId: 's', activeDeviceId: 'local', activeDeviceAt: 1, controlEpoch: 3 });
    controller.abort();
    await expect(send()).rejects.toMatchObject({ name: 'AbortError' });
    expect(api.post).not.toHaveBeenCalled();
});

it('does not mutate a cancelled control read or claim an unowned session', async () => {
    const { send, controller } = fixture();
    api.get.mockImplementation(async () => {
        controller.abort();
        return { sessionId: 's', activeDeviceId: null, controlEpoch: 1 };
    });
    await expect(send()).rejects.toMatchObject({ name: 'AbortError' });
    expect(api.claim).not.toHaveBeenCalled();
    expect(sessionControlStore.getState().get('s').mode).toBe('unknown');
    expect(api.post).not.toHaveBeenCalled();
});
