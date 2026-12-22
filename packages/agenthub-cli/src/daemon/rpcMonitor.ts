/** Retries registrations without disconnecting active agents. One timer per socket. */
export function createRpcMonitor(retry: () => void) {
    let state: 'offline' | 'pending' | 'ready' | 'degraded' = 'offline';
    let timer: ReturnType<typeof setTimeout> | undefined;
    let attempts = 0;
    let errors = false;
    const waiting = new Set<string>();
    const clear = () => {
        clearTimeout(timer);
        timer = undefined;
    };
    function schedule() {
        if (timer || state === 'offline' || state === 'ready') return;
        timer = setTimeout(
            () => {
                timer = undefined;
                attempts = Math.min(attempts + 1, 4);
                errors = false;
                state = 'degraded';
                try {
                    retry();
                } catch {
                    // A rotating transport can reject registration synchronously.
                    errors = true;
                }
                schedule();
            },
            // A live socket may never reconnect. Keep a low-frequency probe
            // after the four fast retries, without disrupting active runners.
            attempts < 4 ? 2000 * 2 ** attempts : 120_000,
        );
        timer.unref?.();
    }
    return {
        connected() {
            clear();
            attempts = 0;
            waiting.clear();
            errors = false;
            state = 'pending';
            schedule();
        },
        disconnected() {
            clear();
            state = 'offline';
        },
        sent(method: string) {
            if (state === 'offline') return;
            waiting.add(method);
            if (state === 'ready') state = 'pending';
            schedule();
        },
        removed(method: string) {
            if (waiting.delete(method) && !waiting.size && !errors && state !== 'offline') {
                state = 'ready';
                attempts = 0;
                clear();
            }
        },
        registered(method?: string) {
            if (method) waiting.delete(method);
            if (state === 'offline' || errors || waiting.size) return;
            state = 'ready';
            attempts = 0;
            clear();
        },
        failed(event: { type: string; superseded?: boolean }) {
            if (event.type !== 'register' || event.superseded || state === 'offline') return;
            errors = true;
            state = 'degraded';
            schedule();
        },
        status: () => state,
    };
}
