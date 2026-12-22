import { createCodexTurnCompletionWaiter, type TurnCompletionResult } from './codexTurnCompletionWaiter';

export type RunCodexSendTurnAndWaitParams = {
    pendingInterrupt: Promise<void> | null;
    timeoutMs?: number;
    setPendingTurn: (resolve: (result: TurnCompletionResult) => void) => void;
    clearPendingTurn: () => void;
    resolveOnTimeout: () => void;
    sendTurn: () => Promise<void>;
};

/** Own the send-and-wait lifecycle while leaving turn state storage in the client. */
export async function runCodexSendTurnAndWait(
    params: RunCodexSendTurnAndWaitParams,
): Promise<TurnCompletionResult> {
    if (params.pendingInterrupt) {
        await params.pendingInterrupt;
        await new Promise((resolve) => setTimeout(resolve, 0));
    }

    const waiter = createCodexTurnCompletionWaiter({
        timeoutMs: params.timeoutMs,
        onTimeout: params.resolveOnTimeout,
    });
    let registered = false;
    try {
        params.setPendingTurn(waiter.resolve);
        registered = true;
        // A disconnect can reject turn/start and settle the operation during
        // the same tick. The terminal event wins. Late transport failures
        // remain observed even if the completion already won the race.
        const started = params.sendTurn().then(() => waiter.completion);
        return await Promise.race([waiter.completion, started]);
    } catch (error) {
        if (registered) params.clearPendingTurn();
        throw error;
    } finally {
        waiter.clear();
    }
}
