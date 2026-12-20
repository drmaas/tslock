import { describe, expect, it, vi } from 'vitest';
import { DsqlTokenProvider } from '../src/dsql-token-provider.js';

describe('DsqlTokenProvider', () => {
  it('reuses a token until the refresh margin and then mints a new one', async () => {
    let now = 0;
    const getDbConnectAuthToken = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce('token-1')
      .mockResolvedValueOnce('token-2');
    const provider = new DsqlTokenProvider({
      signer: { getDbConnectAuthToken },
      tokenLifetimeMs: 1000,
      refreshMarginMs: 100,
      now: () => now,
    });

    await expect(provider.getToken()).resolves.toBe('token-1');
    now = 899;
    await expect(provider.getToken()).resolves.toBe('token-1');
    expect(getDbConnectAuthToken).toHaveBeenCalledTimes(1);

    now = 900;
    await expect(provider.getToken()).resolves.toBe('token-2');
    expect(getDbConnectAuthToken).toHaveBeenCalledTimes(2);
  });

  it('shares one in-flight token request', async () => {
    let resolveToken: ((token: string) => void) | undefined;
    const getDbConnectAuthToken = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          resolveToken = resolve;
        }),
    );
    const provider = new DsqlTokenProvider({
      signer: { getDbConnectAuthToken },
      now: () => 0,
    });

    const first = provider.getToken();
    const second = provider.getToken();
    expect(getDbConnectAuthToken).toHaveBeenCalledTimes(1);
    resolveToken?.('token-1');
    await expect(Promise.all([first, second])).resolves.toEqual(['token-1', 'token-1']);
  });

  it('propagates signer errors and retries on the next call', async () => {
    const getDbConnectAuthToken = vi
      .fn<() => Promise<string>>()
      .mockRejectedValueOnce(new Error('signer failed'))
      .mockResolvedValueOnce('token-1');
    const provider = new DsqlTokenProvider({
      signer: { getDbConnectAuthToken },
      now: () => 0,
    });

    await expect(provider.getToken()).rejects.toThrow('signer failed');
    await expect(provider.getToken()).resolves.toBe('token-1');
    expect(getDbConnectAuthToken).toHaveBeenCalledTimes(2);
  });
});
