import type { AuthCredentials } from '@/auth/tokenStorage';
import type { SessionSnapshotRecord } from './sessionSnapshotApplication';

type SessionPageResponse = {
    data: {
        sessions: SessionSnapshotRecord[];
        nextCursor: string | null;
        hasNext: boolean;
    };
};

type SessionPageRequest = (
    credentials: AuthCredentials,
    path: string,
    options: { signal: AbortSignal },
) => Promise<SessionPageResponse>;

/** Build the transport-only part of snapshot pagination for Sync. */
export function createSessionSnapshotPageFetcher(credentials: AuthCredentials, request: SessionPageRequest) {
    return async (cursor: string | null, signal: AbortSignal) => {
        const query = cursor ? `?limit=200&cursor=${encodeURIComponent(cursor)}` : '?limit=200';
        const response = await request(credentials, `/v2/sessions${query}`, { signal });
        return {
            items: response.data.sessions,
            nextCursor: response.data.nextCursor,
            hasNext: response.data.hasNext,
        };
    };
}
