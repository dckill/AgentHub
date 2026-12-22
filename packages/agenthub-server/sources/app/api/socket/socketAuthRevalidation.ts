type TimerHandle = ReturnType<typeof setInterval>;

export const SOCKET_AUTH_REVALIDATION_INTERVAL_MS = 15_000;
export const SOCKET_AUTH_REVALIDATION_TIMEOUT_MS = 5_000;

export function startSocketAuthRevalidation({
    token,
    verifyToken,
    disconnect,
    intervalMs = SOCKET_AUTH_REVALIDATION_INTERVAL_MS,
    timeoutMs = SOCKET_AUTH_REVALIDATION_TIMEOUT_MS,
    setInterval: schedule = setInterval,
    clearInterval: clear = clearInterval,
}: {
    token: string;
    verifyToken: (token: string) => Promise<unknown>;
    disconnect: (close: boolean) => void;
    intervalMs?: number;
    timeoutMs?: number;
    setInterval?: (callback: () => void, intervalMs: number) => TimerHandle;
    clearInterval?: (handle: TimerHandle) => void;
}): () => void {
    let stopped = false;
    let checking = false;
    let timer: TimerHandle | undefined;
    const stop = () => {
        if (stopped) return;
        stopped = true;
        if (timer !== undefined) {
            clear(timer);
        }
    };
    const check = async () => {
        if (stopped || checking) return;
        checking = true;
        try {
            const verified = await new Promise<unknown>((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('Socket auth revalidation deadline exceeded')), timeoutMs);
                verifyToken(token).then(
                    (result) => { clearTimeout(timer); resolve(result); },
                    (error) => { clearTimeout(timer); reject(error); },
                );
            });
            if (!verified && !stopped) {
                stop();
                disconnect(true);
            }
        } catch {
            if (!stopped) {
                stop();
                disconnect(true);
            }
        } finally {
            checking = false;
        }
    };

    timer = schedule(() => {
        void check();
    }, intervalMs);

    return stop;
}
