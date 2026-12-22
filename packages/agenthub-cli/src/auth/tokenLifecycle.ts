export type TokenLifetime = {
  status: 'valid' | 'expiring' | 'expired' | 'unknown';
  expiresAt?: number;
  remainingMs?: number;
};

const DEFAULT_RENEWAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export function inspectTokenLifetime(
  token: string,
  now = Date.now(),
  renewalWindowMs = DEFAULT_RENEWAL_WINDOW_MS,
): TokenLifetime {
  try {
    const encodedPayload = token.split('.')[1];
    if (!encodedPayload) return { status: 'unknown' };
    const payload = JSON.parse(Buffer.from(encodedPayload, 'base64url').toString('utf8')) as { exp?: unknown; iat?: unknown };
    if (typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) {
      return { status: 'unknown' };
    }
    const expiresAt = payload.exp * 1000;
    const remainingMs = expiresAt - now;
    const windowMs = typeof payload.iat === 'number' && payload.iat < payload.exp
      ? Math.min(renewalWindowMs, (payload.exp - payload.iat) * 1000 / 4)
      : renewalWindowMs;
    return {
      status: remainingMs <= 0 ? 'expired' : remainingMs <= windowMs ? 'expiring' : 'valid',
      expiresAt,
      remainingMs,
    };
  } catch {
    return { status: 'unknown' };
  }
}
