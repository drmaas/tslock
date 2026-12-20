import type { StorageBasedLockProvider } from '@tslock/core';
import { fuzzTests, storageBasedLockProviderIntegrationTests } from '@tslock/test-support';
import { afterAll, beforeAll, describe } from 'vitest';
import { DsqlLockProvider } from '../../src/dsql-lock-provider.js';

const hostname = process.env.TSLOCK_DSQL_HOSTNAME;
const region = process.env.TSLOCK_DSQL_REGION;
const role = process.env.TSLOCK_DSQL_ROLE;
const enabled = process.env.TSLOCK_DSQL_INTEGRATION === '1' && Boolean(hostname && region && role);

describe.skipIf(!enabled)('Aurora DSQL cluster contract', () => {
  let provider: DsqlLockProvider | undefined;

  beforeAll(() => {
    provider = new DsqlLockProvider({
      hostname: hostname!,
      region: region!,
      role: role!,
    });
  });

  const getProvider = async () => {
    if (!provider) throw new Error('Aurora DSQL cluster provider was not initialized');
    return provider;
  };

  storageBasedLockProviderIntegrationTests(getProvider as unknown as () => Promise<StorageBasedLockProvider>);
  fuzzTests(getProvider);

  afterAll(async () => {
    await provider?.close();
    provider = undefined;
  });
});
