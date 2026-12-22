import type { Manager } from 'socket.io-client';

// Engine.IO normally pings every 15s. Only probe after a missed heartbeat,
// then require two failed round trips before replacing this transport.
export function watchTransport(
    manager: Pick<Manager, 'on' | 'off' | 'engine'>,
    probe: (timeoutMs: number) => Promise<unknown>,
    disconnect: () => void,
) {
    let timer: ReturnType<typeof setTimeout>;
    let generation = 0;
    let closed = false;

    function heartbeat() {
        if (closed) return;
        const attempt = ++generation;
        clearTimeout(timer);
        timer = setTimeout(() => void check(attempt), 20_000);
        timer.unref?.();
    }

    async function check(attempt: number) {
        for (let i = 0; i < 2; i++) {
            try {
                await probe(5_000);
                if (attempt === generation) heartbeat();
                return;
            } catch {
                if (attempt !== generation) return;
            }
        }
        stop();
        // Capture the old Node WebSocket before Socket.IO clears the transport.
        // A graceful close on a dead link can keep its RPC rooms alive for 30s.
        const transport = manager.engine?.transport;
        const ws = transport?.name === 'websocket'
            ? (transport as { ws?: { terminate?(): void } }).ws
            : undefined;
        disconnect();
        ws?.terminate?.();
    }

    function stop() {
        if (closed) return;
        closed = true;
        generation++;
        clearTimeout(timer);
        manager.off('ping', heartbeat);
    }

    manager.on('ping', heartbeat);
    heartbeat();
    return stop;
}
