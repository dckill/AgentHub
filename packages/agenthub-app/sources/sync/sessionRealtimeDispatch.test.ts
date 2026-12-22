import { describe, expect, it, vi } from 'vitest';
import type { ApiUpdateContainer } from './apiTypes';
import { dispatchSessionRealtimeUpdate, type SessionRealtimeDispatchContext } from './sessionRealtimeDispatch';

const context = (): SessionRealtimeDispatchContext => ({
    getSession: vi.fn(),
    ensureSessionLoaded: vi.fn(),
    getSessionEncryption: vi.fn(),
    assertCurrent: vi.fn(),
    refreshMissingSession: vi.fn(),
    invalidateSessions: vi.fn(),
    applySession: vi.fn(),
    invalidateGitStatus: vi.fn(),
    refreshMessages: vi.fn(),
    deleteSession: vi.fn(),
    removeSessionEncryption: vi.fn(),
    removeProjectSession: vi.fn(),
    cleanupResources: vi.fn(),
    log: vi.fn(),
    logError: vi.fn(),
});

const envelope = (body: ApiUpdateContainer['body']): ApiUpdateContainer => ({
    id: 'update-1',
    seq: 7,
    createdAt: 100,
    body,
});

describe('session realtime dispatch', () => {
    it('routes new, update, and delete session envelopes with the current snapshot', async () => {
        const params = context();
        const newHandler = vi.fn(async () => undefined);
        const updateHandler = vi.fn(async () => undefined);
        const deleteHandler = vi.fn();

        await expect(
            dispatchSessionRealtimeUpdate(
                envelope({
                    t: 'new-session',
                    id: 'session-1',
                    createdAt: 10,
                    updatedAt: 20,
                }),
                { ...params, handleNewSession: newHandler },
            ),
        ).resolves.toBe(true);
        expect(newHandler).toHaveBeenCalledWith(
            expect.objectContaining({
                ensureSessionLoaded: expect.any(Function),
            }),
        );

        await expect(
            dispatchSessionRealtimeUpdate(
                envelope({
                    t: 'update-session',
                    id: 'session-1',
                }),
                { ...params, handleUpdateSession: updateHandler },
            ),
        ).resolves.toBe(true);
        expect(updateHandler).toHaveBeenCalledWith(
            expect.objectContaining({
                session: undefined,
                seq: 7,
                createdAt: 100,
            }),
        );

        await expect(
            dispatchSessionRealtimeUpdate(
                envelope({
                    t: 'delete-session',
                    sid: 'session-1',
                }),
                { ...params, handleDeleteSession: deleteHandler },
            ),
        ).resolves.toBe(true);
        expect(deleteHandler).toHaveBeenCalledWith(
            expect.objectContaining({
                sessionId: 'session-1',
            }),
        );
    });

    it('returns false without side effects for non-session updates', async () => {
        const params = context();

        await expect(
            dispatchSessionRealtimeUpdate(
                envelope({
                    t: 'delete-machine',
                    machineId: 'machine-1',
                }),
                params,
            ),
        ).resolves.toBe(false);

        expect(params.applySession).not.toHaveBeenCalled();
        expect(params.deleteSession).not.toHaveBeenCalled();
    });
});

it('merges only newer encrypted fields into the live session after decryption', async () => {
    const params = context();
    const original = {
        id: 's',
        seq: 2,
        updatedAt: 10,
        active: true,
        activeAt: 2,
        draft: 'before',
        metadataVersion: 1,
        agentStateVersion: 1,
        agentState: { controlledByUser: false },
    };
    const latest = {
        ...original,
        seq: 10,
        updatedAt: 130,
        active: false,
        activeAt: 120,
        draft: 'after',
        agentStateVersion: 4,
    };
    params.getSession = vi.fn().mockReturnValueOnce(original).mockReturnValue(latest);
    params.getSessionEncryption = () => ({
        decryptMetadata: vi.fn().mockResolvedValue({ path: '/new' }),
        decryptAgentState: vi.fn().mockResolvedValue({ controlledByUser: true }),
    });
    await dispatchSessionRealtimeUpdate(
        envelope({
            t: 'update-session',
            id: 's',
            metadata: { version: 2, value: 'meta' },
            agentState: { version: 3, value: 'state' },
        }),
        params,
    );
    expect(params.applySession).toHaveBeenCalledWith({ ...latest, metadata: { path: '/new' }, metadataVersion: 2 });
    expect(params.invalidateGitStatus).not.toHaveBeenCalled();
    expect(params.refreshMessages).not.toHaveBeenCalled();
});

it('never recreates a deleted session with a delayed result', async () => {
    const params = context();
    params.getSession = vi.fn().mockReturnValueOnce({ id: 's', metadataVersion: 1 });
    params.getSessionEncryption = () => ({
        decryptMetadata: vi.fn().mockResolvedValue({ path: '/new' }),
        decryptAgentState: vi.fn(),
    });
    await dispatchSessionRealtimeUpdate(
        envelope({ t: 'update-session', id: 's', metadata: { version: 2, value: 'meta' } }),
        params,
    );
    expect(params.applySession).not.toHaveBeenCalled();
});
