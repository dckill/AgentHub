import { decodeBase64 } from '@/encryption/base64';
import { decodeUTF8 } from '@/encryption/text';
import type { AuthCredentials } from './tokenStorage';

const RENEWAL_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

function tokenNeedsRenewal(token: string, now: number): boolean {
    try {
        const payload = token.split('.')[1];
        if (!payload) return false;
        const claims = JSON.parse(decodeUTF8(decodeBase64(payload, 'base64url'))) as { exp?: unknown; iat?: unknown };
        if (typeof claims.exp !== 'number' || !Number.isFinite(claims.exp)) return false;
        const windowMs =
            typeof claims.iat === 'number' && claims.iat < claims.exp
                ? Math.min(RENEWAL_WINDOW_MS, ((claims.exp - claims.iat) * 1000) / 4)
                : RENEWAL_WINDOW_MS;
        return claims.exp * 1000 - now <= windowMs;
    } catch {
        // Preserve compatibility with development and legacy opaque tokens.
        return false;
    }
}

export async function refreshCredentialsIfNeeded(
    credentials: AuthCredentials,
    dependencies: {
        now?: () => number;
        isCurrent?: () => boolean;
        getToken: (secret: Uint8Array) => Promise<string>;
        save: (credentials: AuthCredentials) => Promise<boolean>;
    },
): Promise<AuthCredentials> {
    if (!tokenNeedsRenewal(credentials.token, (dependencies.now ?? Date.now)())) {
        return credentials;
    }

    const renewed = {
        ...credentials,
        token: await dependencies.getToken(decodeBase64(credentials.secret, 'base64url')),
    };
    if (!renewed.token?.trim()) throw new Error('Invalid renewed access token');
    if (dependencies.isCurrent && !dependencies.isCurrent()) throw new Error('Account changed during renewal');
    if (!(await dependencies.save(renewed))) {
        throw new Error('Failed to persist renewed credentials');
    }
    return renewed;
}
