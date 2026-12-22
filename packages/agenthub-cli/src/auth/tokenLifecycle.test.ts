import { describe, expect, it } from 'vitest';
import { inspectTokenLifetime } from './tokenLifecycle';

function token(payload: Record<string, unknown>): string {
  return `header.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.signature`;
}

describe('inspectTokenLifetime', () => {
  it('reports an expired token with its exact expiry', () => {
    expect(inspectTokenLifetime(token({ exp: 1_700_000_000 }), 1_700_000_001_000)).toEqual({
      status: 'expired',
      expiresAt: 1_700_000_000_000,
      remainingMs: -1_000,
    });
  });

  it('reports tokens approaching expiry separately from healthy tokens', () => {
    const now = 1_700_000_000_000;
    expect(inspectTokenLifetime(token({ exp: 1_700_086_400 }), now, 2 * 86_400_000).status).toBe('expiring');
    expect(inspectTokenLifetime(token({ exp: 1_700_864_000 }), now, 2 * 86_400_000).status).toBe('valid');
  });

  it('treats malformed or non-expiring credentials as unknown instead of authenticated', () => {
    expect(inspectTokenLifetime('not-a-jwt').status).toBe('unknown');
    expect(inspectTokenLifetime(token({ sub: 'user-1' })).status).toBe('unknown');
  });
});

it('avoids continuous renewal on deployments configured with short-lived access tokens',()=>{
  const issued=1700000000;
  const value=token({iat:issued,exp:issued+3600});
  expect(inspectTokenLifetime(value,issued*1000).status).toBe('valid');
  expect(inspectTokenLifetime(value,(issued+3500)*1000).status).toBe('expiring');
});
