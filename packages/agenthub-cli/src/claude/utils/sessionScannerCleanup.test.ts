import { expect, it, vi } from 'vitest';
import { createSessionScanner } from './sessionScanner';

const { watch, stop } = vi.hoisted(() => {
    const stop = vi.fn();
    return { stop, watch: vi.fn(() => stop) };
});
vi.mock('@/modules/watcher/startFileWatcher', () => ({ startFileWatcher: watch }));

it('releases the current transcript watcher after the last flush, including absent transcripts', async () => {
    const scanner = await createSessionScanner({
        sessionId: 'pending', workingDirectory: '/project', env: { CLAUDE_CONFIG_DIR: '/tmp/agenthub-scanner-missing' },
        onMessage: vi.fn(),
    });
    await scanner.cleanup();
    expect(watch).toHaveBeenCalledTimes(1);
    expect(stop).toHaveBeenCalledTimes(1);
});
