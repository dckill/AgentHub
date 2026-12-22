import { describe, expect, it, vi } from 'vitest';
import { runSyncEventRetention } from './syncEventRetention';

describe('runSyncEventRetention', () => {
    it('deletes at most one bounded batch of events older than retention', async () => {
        const findMany = vi.fn().mockResolvedValue(Array.from({ length: 500 }, (_, index) => ({ id: `event-${index}` })));
        const deleteMany = vi.fn().mockResolvedValue({ count: 500 });
        const now = new Date('2026-09-05T12:00:00.000Z');

        const deleted = await runSyncEventRetention({ accountSyncEvent: { findMany, deleteMany } }, now);

        expect(deleted).toBe(500);
        expect(findMany).toHaveBeenCalledWith({
            where: { createdAt: { lt: new Date('2026-08-06T12:00:00.000Z') } },
            orderBy: { createdAt: 'asc' },
            take: 500,
            select: { id: true },
        });
        expect(deleteMany).toHaveBeenCalledWith({
            where: { id: { in: Array.from({ length: 500 }, (_, index) => `event-${index}`) } },
        });
    });

    it('does not invoke the database when no batch is due', async () => {
        const deleteMany = vi.fn();
        await expect(runSyncEventRetention({ accountSyncEvent: { findMany: vi.fn().mockResolvedValue([]), deleteMany } }, new Date('2026-09-05T12:00:00.000Z'))).resolves.toBe(0);
        expect(deleteMany).not.toHaveBeenCalled();
    });
});
