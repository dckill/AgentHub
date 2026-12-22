export type PendingApprovalResponder = (result: unknown) => void;

type ApprovalResponseWriter = (id: number | string, result: unknown) => void;

export function createPendingApprovalResponder(params: {
    id: number | string;
    cancelResult: unknown;
    pending: Map<number | string, () => void>;
    respond: ApprovalResponseWriter;
}): PendingApprovalResponder {
    let responded = false;
    const respondOnce = (result: unknown): void => {
        if (responded || params.pending.get(params.id) !== cancel) return;
        responded = true;
        params.pending.delete(params.id);
        params.respond(params.id, result);
    };
    const cancel = () => respondOnce(params.cancelResult);
    params.pending.set(params.id, cancel);
    return respondOnce;
}

export function cancelPendingApprovalResponses(pending: Map<number | string, () => void>): number {
    const pendingResponses = Array.from(pending.values());
    for (const cancel of pendingResponses) {
        cancel();
    }
    return pendingResponses.length;
}
