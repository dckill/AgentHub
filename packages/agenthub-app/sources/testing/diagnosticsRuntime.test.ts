import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.doUnmock('node:child_process');
});

it('reports missing native prerequisites without starting a device or touching real reports', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agenthub-contract-'));
    const spawnSync = vi.fn(() => ({ status: 1, stdout: '', stderr: 'unavailable' }));
    vi.doMock('node:child_process', () => ({ spawnSync }));
    vi.stubEnv('AGENTHUB_ANDROID_QA_ARTIFACTS_DIR', dir);
    vi.stubEnv('AGENTHUB_ANDROID_QA_PROFILE', 'invalid');
    vi.stubEnv('AGENTHUB_IOS_QA_ARTIFACTS_DIR', dir);
    vi.stubEnv('AGENTHUB_NATIVE_QA_ARTIFACTS_DIR', dir);
    vi.spyOn(process, 'exit').mockImplementation((code) => {
        throw new Error('exit ' + code);
    });
    const output = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
        await expect(import('@/nativeQa/androidNativeQaCli')).rejects.toThrow('exit 2');
        expect(JSON.parse(output.mock.calls[0][0]).status).toBe('blocked');
        expect(spawnSync).not.toHaveBeenCalled();
        await expect(import('@/nativeQa/iosNativeQaCli')).rejects.toThrow('exit 2');
        expect(spawnSync).toHaveBeenCalledOnce();
        expect(JSON.parse(output.mock.calls[1][0]).reason).toContain('xcrun');
        await expect(import('@/nativeQa/nativeQaEvidenceCli')).rejects.toThrow(/exit [12]/);
        const report = JSON.parse(readFileSync(join(dir, 'agenthub-v02-native-qa-evidence-latest.json'), 'utf8'));
        expect(report.status).not.toBe('completed');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

it('benchmarks full history and bounds inactive retention without a timing-dependent assertion', async () => {
    const reports: any[] = [];
    const write = process.stdout.write.bind(process.stdout);
    vi.spyOn(process.stdout, 'write').mockImplementation((value: any) => {
        if (typeof value === 'string' && value.startsWith('{\n  "runtime"')) reports.push(JSON.parse(value));
        else return write(value);
        return true;
    });
    await import('@/scripts/benchmarkSessionMessageIndex');
    await import('@/scripts/benchmarkInactiveSessionRetention');
    expect(reports[0]).toMatchObject({ historyMessages: 10000, iterations: 200 });
    expect(reports[0].current.p95Ms).toBeGreaterThan(0);
    expect(reports[1].retainedSessions).toBe(reports[1].maxRetainedInactive);
    expect(reports[1].retainedMessages).toBeLessThan(reports[1].totalMessagesLoaded);
}, 30000);
