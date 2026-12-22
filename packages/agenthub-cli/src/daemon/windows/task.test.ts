import { describe, expect, it } from 'vitest';
import { windowsTaskDrift, windowsTaskProblems, type WindowsTask } from './task';

const good: WindowsTask = {
    state: 'Running', managed: true, enabled: true, disallowBattery: false, stopOnBattery: false,
    limit: 'PT0S', catchUp: true, retries: 3, interval: 'PT1M', lastResult: 267009,
};

describe('Windows scheduled daemon', () => {
    it('detects the queued laptop configuration even after a zero exit code', () => {
        const old = { ...good, state: 'Queued', disallowBattery: true, stopOnBattery: true, limit: 'PT72H', lastResult: 0 };
        expect(windowsTaskDrift(old)).toBe(true);
        expect(windowsTaskProblems(old).join(' ')).toMatch(/Queued.*电池.*PT72H/);
    });
    it('does not rewrite a compatible task or interpret the running result as a failure', () => {
        expect(windowsTaskDrift(good)).toBe(false);
        expect(windowsTaskProblems(good)).toEqual([]);
        expect(windowsTaskDrift({ ...good, retries: 0 })).toBe(true);
        expect(windowsTaskDrift({ ...good, interval: 'PT60S' })).toBe(false);
        expect(windowsTaskDrift({ ...good, catchUp: false })).toBe(true);
        expect(windowsTaskProblems({ ...good, state: 'Ready', lastResult: 1 }).join()).toContain('0x1');
    });
});
