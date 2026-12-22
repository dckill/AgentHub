import { fork } from 'node:child_process';
import { join } from 'node:path';
import { expect, it } from 'vitest';

for (const provider of ['claude', 'codex']) {
    it.each(['SIGINT', 'SIGTERM', 'archive', 'disconnect', 'exception'])(
        provider + ' flushes exactly one terminal turn on %s despite a second shutdown request',
        async (reason) => {
            const child = fork(join(__dirname, 'runnerExit.fixture.ts'), [provider], {
                execArgv: ['--import', require.resolve('tsx')],
                stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
            });
            const messages: unknown[] = [];
            const signal = reason === 'SIGINT' ? 'SIGINT' : 'SIGTERM';
            const sendSignal = () => { if (process.platform !== 'win32') child.kill(signal); };
            const code = await new Promise<number | null>((resolve, reject) => {
                const timer = setTimeout(() => { child.kill(); reject(new Error('runner fixture timed out')); }, 8000);
                child.once('error', reject);
                child.once('exit', code => { clearTimeout(timer); resolve(code); });
                child.on('message', message => {
                    if (message === 'ready') child.send(reason);
                    else if (message === 'signal') sendSignal();
                    else if (message === 'flushing') {
                        sendSignal();
                        setTimeout(() => { if (child.connected) child.send('release'); }, 40);
                    } else messages.push(message);
                });
            });
            expect(code).toBe(0);
            const status = reason === 'disconnect' || reason === 'exception' ? 'failed' : 'cancelled';
            expect(messages).toEqual([{ thinking: false, events: ['turn-end:' + status, 'archived', 'flushed', 'session-end', 'closed'] }]);
        }, 10000,
    );
}
