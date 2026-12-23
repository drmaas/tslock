import { fuzzTests, lockProviderIntegrationTests } from '@tslock/test-support';
import { Client } from 'hazelcast-client';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll } from 'vitest';
import { HazelcastLockProvider } from '../../src/hazelcast-lock-provider.js';

let container: StartedTestContainer | undefined;
let client: Client | undefined;
let provider: HazelcastLockProvider | undefined;

beforeAll(async () => {
  container = await new GenericContainer('hazelcast/hazelcast:5.5.0-slim')
    .withEnvironment({ JAVA_OPTS: '-Xms256m -Xmx512m' })
    .withExposedPorts(5701)
    .withWaitStrategy(Wait.forLogMessage(/Members \{size:1/))
    .withStartupTimeout(180_000)
    .start();
  try {
    client = await Client.newHazelcastClient({
      clusterName: 'dev',
      network: {
        clusterMembers: [`${container.getHost()}:${container.getMappedPort(5701)}`],
        smartRouting: false,
      },
    });
    provider = new HazelcastLockProvider(client);
  } catch (error) {
    await client?.shutdown().catch(() => undefined);
    await container.stop().catch(() => undefined);
    client = undefined;
    container = undefined;
    throw error;
  }
}, 180_000);

const getProvider = async () => {
  if (!provider) throw new Error('Hazelcast integration provider was not initialized');
  return provider;
};

lockProviderIntegrationTests(getProvider);
fuzzTests(getProvider);

afterAll(async () => {
  try {
    await client?.shutdown();
  } finally {
    await container?.stop();
  }
});
