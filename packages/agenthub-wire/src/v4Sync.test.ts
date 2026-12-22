import { describe, expect, it } from 'vitest';
import { v4SyncResponseSchema } from './v4Sync';

describe('v4 sync schema', () => {
  it('accepts empty cursor responses for snapshot fallback', () => {
    expect(v4SyncResponseSchema.parse({ cursor: 4, retentionFloor: 4, events: [], requiresSnapshot: true, hasMore: false, nextCursor: null })).toEqual({
      cursor: 4,
      retentionFloor: 4,
      events: [],
        requiresSnapshot: true,
        hasMore: false,
        nextCursor: null,
    });
  });

  it('accepts durable event-log message events', () => {
    expect(v4SyncResponseSchema.safeParse({
      cursor: 5,
        retentionFloor: 0,
        requiresSnapshot: false,
        hasMore: false,
        nextCursor: null,
      events: [{ type: 'message-created', seq: 5, sessionId: 's1', messageId: 'm1', sessionSeq: 2 }],
    }).success).toBe(true);
  });
});
