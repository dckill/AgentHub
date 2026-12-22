import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  post: vi.fn(),
  read: vi.fn(),
  writeCredentials: vi.fn(),
}));

vi.mock('axios', () => ({ default: { post: mocks.post } }));
vi.mock('@/configuration', () => ({ configuration: { serverUrl: 'https://server.test', currentCliVersion: '1.2.3' } }));
vi.mock('@/persistence', () => ({ writeCredentials: mocks.writeCredentials, readCredentials: mocks.read }));

import { renewCredentialsIfNeeded } from './credentialRenewal';

function token(exp: number): string {
  return `header.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.signature`;
}

describe('renewCredentialsIfNeeded', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.post.mockResolvedValue({ data: { token: token(Math.floor(Date.now() / 1000) + 2_592_000), refreshToken: 'next-refresh' } });
  });

  it('rotates and persists an expired terminal credential', async () => {
    const credentials = {
      token: token(1), refreshToken: 'old-refresh',
      encryption: { type: 'legacy' as const, secret: new Uint8Array(32) },
    };

    mocks.read.mockResolvedValue(credentials);
    const renewed = await renewCredentialsIfNeeded(credentials);

    expect(mocks.post).toHaveBeenCalledWith('https://server.test/v1/auth/refresh', { refreshToken: 'old-refresh' }, expect.anything());
    expect(renewed.refreshToken).toBe('next-refresh');
    expect(mocks.writeCredentials).toHaveBeenCalledWith(renewed);
  });

  it('leaves legacy credentials without a refresh credential untouched', async () => {
    const credentials = { token: token(1), encryption: { type: 'legacy' as const, secret: new Uint8Array(32) } };
    await expect(renewCredentialsIfNeeded(credentials)).resolves.toBe(credentials);
    expect(mocks.post).not.toHaveBeenCalled();
  });
});

const old = {token:token(1),refreshToken:'old', encryption:{type:'legacy' as const,secret:new Uint8Array(32)}};
const fresh = {...old,token:token(Math.floor(Date.now()/1000)+2592000),refreshToken:'next'};
describe('renewal across running sessions',()=>{
  beforeEach(()=>{
    vi.resetAllMocks();
    mocks.read.mockResolvedValue(old);
    mocks.post.mockResolvedValue({data:fresh});
  });
  it('coalesces concurrent refreshes and uses a bounded non-redirecting request',async()=>{
    await Promise.all([renewCredentialsIfNeeded(old),renewCredentialsIfNeeded({...old})]);
    expect(mocks.post).toHaveBeenCalledTimes(1);
    expect(mocks.post.mock.calls[0][2]).toMatchObject({maxRedirects:0,timeout:expect.any(Number)});
    expect(mocks.writeCredentials).toHaveBeenCalledOnce();
  });
  it('adopts an earlier rotation from another process before replaying a stale refresh',async()=>{
    mocks.read.mockResolvedValue(fresh);
    expect(await renewCredentialsIfNeeded(old)).toEqual(fresh);
    expect(mocks.post).not.toHaveBeenCalled();
  });
  it('does not revive a signed-out account or overwrite a replacement account',async()=>{
    for(const value of [null,{...fresh,encryption:{type:'legacy',secret:new Uint8Array(32).fill(7)}}]){
      mocks.read.mockResolvedValueOnce(old).mockResolvedValueOnce(value);
      await expect(renewCredentialsIfNeeded(old)).rejects.toThrow(/changed/);
    }
    expect(mocks.writeCredentials).not.toHaveBeenCalled();
  });
  it('never persists an incomplete rotation response',async()=>{
    mocks.post.mockResolvedValue({data:{token:fresh.token}});
    await expect(renewCredentialsIfNeeded(old)).rejects.toThrow();
    expect(mocks.writeCredentials).not.toHaveBeenCalled();
  });
  it('adopts a concurrent rotation when the stale request comes back unauthorized',async()=>{
    mocks.post.mockRejectedValue({response:{status:401},isAxiosError:true});
    mocks.read.mockResolvedValueOnce(old).mockResolvedValueOnce(fresh);
    expect(await renewCredentialsIfNeeded(old)).toEqual(fresh);
    expect(mocks.writeCredentials).not.toHaveBeenCalled();
  });
});
