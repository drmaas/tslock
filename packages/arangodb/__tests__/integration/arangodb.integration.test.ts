import { extensibleLockProviderIntegrationTests, fuzzTests } from '@tslock/test-support';
import { Database } from 'arangojs';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll } from 'vitest';
import { createArangoDbLockProvider } from '../../src/arangodb-lock-provider.js';

let container: StartedTestContainer | undefined;
let database: Database | undefined;
let provider: ReturnType<typeof createArangoDbLockProvider> | undefined;

beforeAll(async () => {
  container = await new GenericContainer('arangodb:3.12')
    .withEnvironment({ ARANGO_NO_AUTH: '1' })
    .withExposedPorts(8529)
    .withWaitStrategy(Wait.forHttp('/_api/version', 8529).forStatusCode(200))
    .withStartupTimeout(120_000)
    .start();
  try {
    database = new Database({ url: `http://${container.getHost()}:${container.getMappedPort(8529)}` });
    await database.createCollection('shedLock');
    provider = createArangoDbLockProvider(database, { collection: 'shedLock' });
  } catch (error) {
    database?.close();
    await container.stop().catch(() => undefined);
    database = undefined;
    container = undefined;
    throw error;
  }
}, 120_000);

const getProvider = async () => {
  if (!provider) throw new Error('ArangoDB integration provider was not initialized');
  return provider;
};

extensibleLockProviderIntegrationTests(getProvider);
fuzzTests(getProvider);

afterAll(async () => {
  try {
    database?.close();
  } finally {
    await container?.stop();
  }
});
