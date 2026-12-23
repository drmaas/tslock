import { BucketDefinition, CouchbaseContainer, CouchbaseService } from '@testcontainers/couchbase';
import { extensibleLockProviderIntegrationTests, fuzzTests } from '@tslock/test-support';
import { type Cluster, connect, ServiceType } from 'couchbase';
import { afterAll, beforeAll } from 'vitest';
import { CouchbaseLockProvider } from '../../src/couchbase-lock-provider.js';

let container: Awaited<ReturnType<CouchbaseContainer['start']>> | undefined;
let cluster: Cluster | undefined;
let provider: CouchbaseLockProvider | undefined;

beforeAll(async () => {
  container = await new CouchbaseContainer('couchbase/server:7.6.2')
    .withCredentials('Administrator', 'password')
    .withBucket(new BucketDefinition('shedlock-test').withPrimaryIndex(false))
    .withEnabledServices(CouchbaseService.KV)
    .withStartupTimeout(180_000)
    .start();
  try {
    cluster = await connect(container.getConnectionString(), {
      username: container.getUsername(),
      password: container.getPassword(),
    });
    const bucket = cluster.bucket('shedlock-test');
    await bucket.waitUntilReady(10_000, { serviceTypes: [ServiceType.KeyValue] });
    provider = new CouchbaseLockProvider(bucket.defaultCollection());
  } catch (error) {
    await cluster?.close().catch(() => undefined);
    await container.stop().catch(() => undefined);
    cluster = undefined;
    container = undefined;
    throw error;
  }
}, 180_000);

const getProvider = async () => {
  if (!provider) throw new Error('Couchbase integration provider was not initialized');
  return provider;
};

extensibleLockProviderIntegrationTests(getProvider);
fuzzTests(getProvider);

afterAll(async () => {
  try {
    await cluster?.close();
  } finally {
    await container?.stop();
  }
});
