import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    forever: vi.fn(),
    delay: vi.fn(),
    sessionFindMany: vi.fn(),
    sessionUpdateManyAndReturn: vi.fn(),
    machineFindMany: vi.fn(),
    machineUpdateManyAndReturn: vi.fn(),
    externalShareUpdateMany: vi.fn(),
    activityCache: { invalidateSession: vi.fn(), clearSessionUpdates: vi.fn(), hasRecentSessionHeartbeat: vi.fn(), hasRecentMachineHeartbeat: vi.fn() },
}));

vi.mock('@/utils/forever', () => ({ forever: mocks.forever }));
vi.mock('@/utils/delay', () => ({ delay: mocks.delay }));
vi.mock('@/utils/shutdown', () => ({ shutdownSignal: new AbortController().signal }));
vi.mock('@/storage/db', () => ({
    db: {
        session: {
            findMany: mocks.sessionFindMany,
            updateManyAndReturn: mocks.sessionUpdateManyAndReturn,
        },
        machine: {
            findMany: mocks.machineFindMany,
            updateManyAndReturn: mocks.machineUpdateManyAndReturn,
        },
        externalShare: {
            updateMany: mocks.externalShareUpdateMany,
        },
    },
}));
vi.mock('@/app/events/eventRouter', () => ({
    eventRouter: { emitEphemeral: vi.fn() },
    buildSessionActivityEphemeral: vi.fn(),
    buildMachineActivityEphemeral: vi.fn(),
}));
vi.mock('@/app/presence/sessionCache', () => ({ activityCache: mocks.activityCache }));

import { startTimeout } from './timeout';

describe('presence timeout lifecycle', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        mocks.sessionFindMany.mockResolvedValueOnce([]).mockRejectedValueOnce(
            new Error('timeout callback started a second sweep'),
        );
        mocks.machineFindMany.mockResolvedValue([]);
        mocks.externalShareUpdateMany.mockResolvedValue({ count: 0 });
        mocks.delay.mockResolvedValue(undefined);
    });

    it('performs one sweep per forever callback so shutdown can regain control', async () => {
        let sweep: (() => Promise<void>) | undefined;
        mocks.forever.mockImplementation((_name: string, callback: () => Promise<void>) => {
            sweep = callback;
        });

        startTimeout();
        expect(sweep).toBeTypeOf('function');
        await expect(sweep!()).resolves.toBeUndefined();

        expect(mocks.sessionFindMany).toHaveBeenCalledOnce();
        expect(mocks.machineFindMany).toHaveBeenCalledOnce();
        expect(mocks.externalShareUpdateMany).toHaveBeenCalledOnce();
        expect(mocks.delay).toHaveBeenCalledOnce();
    });

    it('suppresses cached session heartbeats after confirmed timeout deactivation', async () => {
        let sweep: (() => Promise<void>) | undefined;
        mocks.forever.mockImplementation((_name: string, callback: () => Promise<void>) => {
            sweep = callback;
        });
        mocks.sessionFindMany.mockReset();
        mocks.sessionFindMany.mockResolvedValueOnce([{
            id: 's1',
            accountId: 'u1',
            active: true,
            lastActiveAt: new Date(1),
        }]);
        mocks.sessionUpdateManyAndReturn.mockResolvedValueOnce([{
            id: 's1',
            lastActiveAt: new Date(2),
        }]);

        startTimeout();
        await sweep!();

        expect(mocks.activityCache.invalidateSession).toHaveBeenCalledWith('s1', 'u1');
        expect(mocks.activityCache.clearSessionUpdates).not.toHaveBeenCalled();
        expect(mocks.sessionUpdateManyAndReturn).toHaveBeenCalledWith(expect.objectContaining({
            where: { id: 's1', active: true, lastActiveAt: new Date(1) },
        }));
    });
});

it('guards timeout writes against heartbeat races and keeps a recovered session usable', async () => {
    vi.clearAllMocks();
    let tick!: () => Promise<void>;
    mocks.forever.mockImplementation((_name: string, callback: () => Promise<void>) => { tick = callback; });
    const expired = { id:'row', accountId:'u', active:true, lastActiveAt:new Date(1) };
    mocks.sessionFindMany.mockReset().mockResolvedValue([expired]);
    mocks.machineFindMany.mockReset().mockResolvedValue([expired]);
    mocks.sessionUpdateManyAndReturn.mockResolvedValue([]);
    mocks.machineUpdateManyAndReturn.mockResolvedValue([]);
    startTimeout();
    await tick();
    for (const update of [mocks.sessionUpdateManyAndReturn, mocks.machineUpdateManyAndReturn]) {
        expect(update.mock.calls[0][0].where.lastActiveAt).toEqual(expired.lastActiveAt);
    }
    expect(mocks.activityCache.clearSessionUpdates).not.toHaveBeenCalled();
});
