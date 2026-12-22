import { afterEach, expect, it, vi } from 'vitest';
import { readCodexCliVersion } from './codexRuntimeCapabilities';

const execute = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', () => ({ exec: execute }));
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });

it('shares a bounded version probe, expires it, and separates different executable paths', async () => {
    vi.useFakeTimers();
    const pending = Array.from({length: 32}, () => readCodexCliVersion());
    expect(execute).toHaveBeenCalledOnce();
    const [command, options, done] = execute.mock.calls[0];
    expect(command).toBe('codex --version');
    expect(options.timeout).toBeGreaterThan(0);
    expect(options.maxBuffer).toBeLessThanOrEqual(16384);
    done(null, 'codex-cli 0.177.3\n');
    expect(new Set(await Promise.all(pending))).toEqual(new Set(['codex-cli 0.177.3']));
    await readCodexCliVersion();
    expect(execute).toHaveBeenCalledOnce();
    vi.advanceTimersByTime(31000);
    const refreshed = readCodexCliVersion();
    execute.mock.calls[1][2](new Error('timeout'), '');
    await expect(refreshed).resolves.toBeUndefined();
    vi.advanceTimersByTime(3500);
    const next = readCodexCliVersion();
    vi.stubEnv('PATH','/other-bin');
    const replacement = readCodexCliVersion();
    execute.mock.calls[3][2](null, 'codex-cli 0.177.4');
    execute.mock.calls[2][2](null, 'codex-cli 0.177.3');
    await Promise.all([next, replacement]);
    expect(await readCodexCliVersion()).toBe('codex-cli 0.177.4');
    expect(execute).toHaveBeenCalledTimes(4);
});
