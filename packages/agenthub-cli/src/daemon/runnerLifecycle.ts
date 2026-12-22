import { SESSION_MAX_AGE_MS } from './sessionHistory';
import type { SpawnSessionResult } from '../modules/common/registerCommonHandlers';
import type { TrackedSession } from './types';
import { markSessionExited, SessionStopStateRegistry, type StopSessionState } from './sessionStopState';
import { probeExternalProcessState } from './externalProcessMonitor';

export function createHeartbeatTask(
  task: (signal: AbortSignal) => Promise<void>,
  onError: (error: unknown) => void,
  signal: AbortSignal = new AbortController().signal,
) {
  let running = false;
  return async () => {
    if (running || signal.aborted) return;
    running = true;
    try { await task(signal); }
    catch (error) { onError(error); }
    finally { running = false; }
  };
}

export function createRunnerLifecycle(options: {
  live: Map<number, TrackedSession>;
  finished: Map<string, TrackedSession>;
  archive: (id: string, runner: TrackedSession) => Promise<void>;
  onError: (error: unknown) => void;
}) {
  const { live, finished, archive, onError } = options;
  const finishedAt = new Map<string, number>();
  function forget(id: string) {
    finished.delete(id);
    finishedAt.delete(id);
  }
  function prune(now: number) {
    for (const [id, timestamp] of finishedAt) {
      if (finished.size <= 128 && now - timestamp < SESSION_MAX_AGE_MS) break;
      forget(id);
    }
  }
  function lookup(id: string, load: (key: string) => TrackedSession | undefined) {
    prune(Date.now());
    return owner(id) ?? finished.get(id) ?? load(id);
  }
  const terminal = new SessionStopStateRegistry({ retentionMs: 60_000 });
  const archiving = new Map<string, Promise<void>>();
  // Object identity matters: an error/exit callback can outlive its PID.
  const waiting = new Map<TrackedSession, (result: SpawnSessionResult) => void>();

  function waitForRegistration(runner: TrackedSession, timeoutMs: number): Promise<SpawnSessionResult> {
    return new Promise(resolve => {
      const timeout = setTimeout(() => settle({
        type: 'error', errorMessage: `Session webhook timeout for PID ${runner.pid} after ${timeoutMs}ms`,
      }), timeoutMs);
      const settle = (result: SpawnSessionResult) => {
        clearTimeout(timeout);
        waiting.delete(runner);
        resolve(result);
      };
      waiting.set(runner, settle);
    });
  }

  function registered(runner: TrackedSession) {
    if (live.get(runner.pid) !== runner || !runner.agentHubSessionId) return;
    if (runner.lifecycleState && runner.lifecycleState !== 'running') {
      waiting.get(runner)?.({ type: 'error', errorMessage: 'Session stopped during startup' });
      return;
    }
    waiting.get(runner)?.({ type: 'success', sessionId: runner.agentHubSessionId });
  }

  function owner(id: string) {
    return Array.from(live.values()).find(item => item.agentHubSessionId === id || item.requestedResume === id);
  }

  function stopTarget(id: string): { runner: TrackedSession } | { state: StopSessionState } {
    const runner = owner(id) ?? (/^PID-[1-9]\d*$/.test(id) ? live.get(Number(id.slice(4))) : undefined);
    return runner ? { runner } : { state: terminal.get(id) ?? 'not-found' };
  }

  function exit(runner: TrackedSession, reason = 'process exited before registration') {
    if (live.get(runner.pid) !== runner) return;
    live.delete(runner.pid);
    clearTimeout(runner.stopTimer);
    runner.stopTimer = undefined;
    runner.lifecycleState = markSessionExited(runner.lifecycleState ?? 'running');
    waiting.get(runner)?.({ type: 'error', errorMessage: `Session failed before webhook for PID ${runner.pid}: ${reason}` });
    const id = runner.agentHubSessionId;
    if (!id || owner(id)) return;
    terminal.record(id, runner.lifecycleState === 'timeout' ? 'timeout' : 'exited');
    if (runner.encryption) {
      // A ChildProcess holds streams, listeners and a closure over its launch.
      // Cold entries are available from the persisted session snapshot.
      runner.childProcess = undefined;
      forget(id);
      finished.set(id, runner);
      const now = Date.now();
      finishedAt.set(id, now);
      prune(now);
    }
    const pending = Promise.resolve().then(async () => {
      if (!owner(id)) await archive(id, runner);
    }).catch(onError).finally(() => {
      if (archiving.get(id) === pending) archiving.delete(id);
    });
    archiving.set(id, pending);
  }

  async function reconcile(probe = probeExternalProcessState) {
    for (const runner of Array.from(live.values())) {
      if (live.get(runner.pid) !== runner) continue;
      if (await probe(runner.pid) === 'exited') exit(runner);
    }
  }

  return {
    registered, exit, owner, lookup, stopTarget, waitForRegistration, reconcile,
    async beforeResume(id: string) { await archiving.get(id); },
  };
}
