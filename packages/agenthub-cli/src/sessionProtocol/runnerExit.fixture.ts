import { closeClaudeTurnWithStatus } from '../claude/utils/sessionProtocolMapper';
import { closeCodexTurnWithStatus } from '../codex/utils/sessionProtocolMapper';
import { createRunnerShutdownCoordinator } from './RunnerShutdownCoordinator';
import { registerRunnerFatalHandlers, registerRunnerSignalHandlers } from './processSignalHandlers';

const mapper = process.argv[2] === 'claude' ? closeClaudeTurnWithStatus : closeCodexTurnWithStatus;
const events: string[] = [];
const state = { currentTurnId: 'turn-1' };
let thinking = true;
const coordinator = createRunnerShutdownCoordinator({
    stopAcceptingTurns() {},
    abortBackend() {},
    closeActiveTurn(status) {
        for (const envelope of mapper(state, status).envelopes) {
            if (envelope.ev.t === 'turn-end') events.push('turn-end:' + envelope.ev.status);
        }
    },
    publishThinkingFalse() { thinking = false; },
    markArchived() { events.push('archived'); },
    sendSessionDeath() { events.push('session-end'); },
    async flush() {
        process.send!('flushing');
        await new Promise<void>(resolve => {
            process.once('message', () => {
                if (process.platform === 'win32') process.emit('SIGTERM');
                resolve();
            });
        });
        events.push('flushed');
    },
    closeSession() { events.push('closed'); },
    cleanupLocalResources() {
        disposeSignals();
        disposeFatal();
        process.send!({ events, thinking }, () => process.disconnect());
    },
});
function shutdown(reason: string) {
    return coordinator.shutdown({ reason, turnStatus: ['disconnect', 'exception'].includes(reason) ? 'failed' : 'cancelled' });
}
const disposeSignals = registerRunnerSignalHandlers({ onSigterm: () => shutdown('SIGTERM'), onSigint: () => shutdown('SIGINT') });
const disposeFatal = registerRunnerFatalHandlers({
    onUncaughtException: () => shutdown('exception'), onUnhandledRejection: () => shutdown('exception'),
});
process.on('message', (message: string) => {
    if (message === 'release') return;
    if (message === 'exception') throw new Error('fixture backend failure');
    if (message === 'disconnect' || message === 'archive') void shutdown(message);
    else if (process.platform === 'win32') process.emit(message === 'SIGTERM' ? 'SIGTERM' : 'SIGINT');
    else process.send!('signal');
});
process.send!('ready');
