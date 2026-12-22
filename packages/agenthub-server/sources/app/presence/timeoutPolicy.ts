// The timeout scanner preserves lastActiveAt and stamps thinkingAt. Explicit
// ends and archives stamp both at the same time. Keep both paths in sync.
export const SESSION_IDLE_TIMEOUT_MS = 10 * 60_000;
