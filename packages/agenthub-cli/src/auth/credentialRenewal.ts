import axios from 'axios';
import { configuration } from '@/configuration';
import { type Credentials, readCredentials, writeCredentials } from '@/persistence';
import { inspectTokenLifetime } from './tokenLifecycle';

const rotations = new Map<string, Promise<Credentials>>();

function sameMachine(a: Credentials, b: Credentials): boolean {
    const x = a.encryption;
    const y = b.encryption;
    if (x.type === 'legacy') return y.type === 'legacy' && Buffer.from(x.secret).equals(y.secret);
    return (
        y.type === 'dataKey' &&
        Buffer.from(x.publicKey).equals(y.publicKey) &&
        Buffer.from(x.machineKey).equals(y.machineKey)
    );
}

// Other CLI processes can rotate first. Never use the result for a different pairing.
async function replacementFor(previous: Credentials): Promise<Credentials | null> {
    const disk = await readCredentials();
    if (!disk || !sameMachine(previous, disk)) throw new Error('AgentHub account changed during renewal');
    if (disk.token === previous.token && disk.refreshToken === previous.refreshToken) return null;
    if (inspectTokenLifetime(disk.token).status === 'expired')
        throw new Error('AgentHub credentials changed during renewal');
    return disk;
}

async function rotate(previous: Credentials): Promise<Credentials> {
    const existing = await replacementFor(previous);
    if (existing) return existing;
    if (!previous.refreshToken) return previous;
    let response;
    try {
        response = await axios.post(
            configuration.serverUrl + '/v1/auth/refresh',
            {
                refreshToken: previous.refreshToken,
            },
            {
                headers: { 'X-AgentHub-Client': 'cli/' + configuration.currentCliVersion },
                timeout: 15000,
                maxRedirects: 0,
            },
        );
    } catch (error) {
        const replacement = await replacementFor(previous);
        if (replacement) return replacement;
        // Failed proactive renewal must not interrupt an otherwise valid access token.
        if (inspectTokenLifetime(previous.token).status === 'expiring') return previous;
        throw error;
    }
    const { token, refreshToken } = response.data ?? {};
    if (
        typeof token !== 'string' ||
        !token.trim() ||
        typeof refreshToken !== 'string' ||
        !refreshToken.trim() ||
        !['valid', 'expiring'].includes(inspectTokenLifetime(token).status)
    ) {
        throw new Error('Invalid terminal credential renewal response');
    }
    const newer = await replacementFor(previous);
    if (newer) return newer;
    const renewed = { ...previous, token, refreshToken };
    await writeCredentials(renewed);
    return renewed;
}

export async function renewCredentialsIfNeeded(credentials: Credentials): Promise<Credentials> {
    const { status } = inspectTokenLifetime(credentials.token);
    if (status !== 'expired' && status !== 'expiring') return credentials;
    if (!credentials.refreshToken) return credentials;
    const key = credentials.refreshToken;
    const pending = rotations.get(key);
    if (pending) {
        const result = await pending;
        if (!sameMachine(result, credentials)) throw new Error('AgentHub account changed during renewal');
        return result;
    }
    const work = rotate(credentials);
    rotations.set(key, work);
    try {
        return await work;
    } finally {
        rotations.delete(key);
    }
}
