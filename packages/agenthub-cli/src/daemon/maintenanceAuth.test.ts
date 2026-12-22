import { afterEach, expect, it, vi } from 'vitest';
import { runMaintenance } from './maintenance';

const fixture = vi.hoisted(() => ({
    apply: vi.fn(),
    service: vi.fn(),
    read: vi.fn(),
}));
vi.mock('./serviceMaintenance', () => ({ inspectService: fixture.service, enableLinger: vi.fn() }));
vi.mock('@/persistence', () => ({ readCredentials: fixture.read, readDaemonState: async () => null }));
vi.mock('@/configuration', () => ({
    configuration: { agentHubHomeDir: '/tmp/test-only', currentCliVersion: 'test' },
}));

afterEach(() => vi.restoreAllMocks());

it('reports expired credentials during a systemd restart without asserting a conflicting process', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    fixture.read.mockResolvedValue({ token: 'header.eyJleHAiOjF9.signature', refreshToken: 'old' });
    fixture.service.mockReturnValue({
        available: true,
        installed: true,
        managed: true,
        enabled: true,
        running: true,
        pid: 0,
        linger: 'yes',
        configDrift: true,
        pathChanged: false,
        apply: fixture.apply,
    });
    const report = await runMaintenance('fix', true);
    expect(report.authenticated).toBe(false);
    expect(report.issues.join(' ')).toMatch(/过期.*agenthub auth login/);
    expect(report.issues.join(' ')).not.toMatch(/归属与用户服务不一致|进程存在/);
    expect(fixture.apply).not.toHaveBeenCalled();
    expect(JSON.stringify(report)).not.toContain('signature');
});
