// One reconnect subscription per session, even when two panes share a conversation.
type Viewers = { tokens: Set<symbol>; release?: () => void };
const subscriptions = new Map<string, Viewers>();
let account: number | null | undefined;

function clear() {
    for (const viewers of subscriptions.values()) viewers.release?.();
    subscriptions.clear();
}

export const visibleSessionHistory = {
    watch(
        sessionId: string,
        sync?: { getAccountGeneration(): number | null; watchVisibleSession(id: string): () => void },
    ) {
        const generation = sync?.getAccountGeneration();
        if (account !== generation) {
            clear();
            account = generation;
        }
        const viewers = subscriptions.get(sessionId) ?? {
            tokens: new Set<symbol>(),
            release: sync?.watchVisibleSession(sessionId),
        };
        const token = Symbol();
        viewers.tokens.add(token);
        subscriptions.set(sessionId, viewers);
        return () => {
            viewers.tokens.delete(token);
            if (!viewers.tokens.size && subscriptions.get(sessionId) === viewers) {
                viewers.release?.();
                subscriptions.delete(sessionId);
            }
        };
    },
    ids: () => subscriptions.keys(),
    has: (sessionId: string) => subscriptions.has(sessionId),
    clear,
};
