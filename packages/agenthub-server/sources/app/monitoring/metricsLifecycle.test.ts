import { beforeEach, describe, expect, it, vi } from 'vitest';

const listen = vi.fn();
const close = vi.fn();
const get = vi.fn();
const onShutdown = vi.fn();

vi.mock('fastify', () => ({
    default: vi.fn(() => ({ get, listen, close })),
}));
vi.mock('@/storage/db', () => ({
    db: { $metrics: { prometheus: vi.fn() } },
}));
vi.mock('@/app/monitoring/metrics2', () => ({
    register: { metrics: vi.fn() },
}));
vi.mock('@/utils/shutdown', () => ({ onShutdown }));

describe('metrics server lifecycle', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        listen.mockResolvedValue(undefined);
        close.mockResolvedValue(undefined);
        process.env.METRICS_ENABLED = 'true';
    });

    it('registers the metrics listener for graceful shutdown', async () => {
        const { startMetricsServer } = await import('./metrics');

        await startMetricsServer();

        expect(onShutdown).toHaveBeenCalledWith('metrics-api', expect.any(Function));
        const shutdown = onShutdown.mock.calls[0]?.[1] as (() => Promise<void>) | undefined;
        await shutdown?.();
        expect(close).toHaveBeenCalledTimes(1);
    });
});
