import { extensibleLockProviderIntegrationTests, fuzzTests } from '@tslock/test-support';
import cassandra from 'cassandra-driver';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll } from 'vitest';
import { CassandraLockProvider, createLockTable } from '../../src/cassandra-lock-provider.js';

const KEYSPACE = 'shedlock_test';

let container: StartedTestContainer | undefined;
let adminClient: cassandra.Client | undefined;
let lockClient: cassandra.Client | undefined;
let provider: CassandraLockProvider | undefined;

async function waitForCassandra(client: cassandra.Client): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 90; attempt++) {
    try {
      await client.execute('SELECT release_version FROM system.local');
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Cassandra did not become ready');
}

beforeAll(async () => {
  container = await new GenericContainer('cassandra:4.1')
    .withEnvironment({
      CASSANDRA_LISTEN_ADDRESS: 'auto',
      CASSANDRA_BROADCAST_ADDRESS: 'localhost',
    })
    .withExposedPorts(9042)
    .withWaitStrategy(Wait.forListeningPorts())
    .withStartupTimeout(180_000)
    .start();
  try {
    const contactPoints = [`${container.getHost()}:${container.getMappedPort(9042)}`];
    adminClient = new cassandra.Client({ contactPoints, localDataCenter: 'datacenter1' });
    await waitForCassandra(adminClient);
    await adminClient.execute(
      `CREATE KEYSPACE IF NOT EXISTS ${KEYSPACE} WITH replication = {'class': 'SimpleStrategy', 'replication_factor': 1}`,
    );
    await createLockTable(adminClient, { keyspace: KEYSPACE });
    await adminClient.shutdown();
    adminClient = undefined;

    lockClient = new cassandra.Client({
      contactPoints,
      localDataCenter: 'datacenter1',
      keyspace: KEYSPACE,
    });
    await lockClient.connect();
    provider = new CassandraLockProvider(lockClient, { keyspace: KEYSPACE });
  } catch (error) {
    await adminClient?.shutdown().catch(() => undefined);
    await lockClient?.shutdown().catch(() => undefined);
    await container.stop().catch(() => undefined);
    adminClient = undefined;
    lockClient = undefined;
    container = undefined;
    throw error;
  }
}, 180_000);

const getProvider = async () => {
  if (!provider) throw new Error('Cassandra integration provider was not initialized');
  return provider;
};

extensibleLockProviderIntegrationTests(getProvider);
fuzzTests(getProvider);

afterAll(async () => {
  try {
    await adminClient?.shutdown();
  } finally {
    try {
      await lockClient?.shutdown();
    } finally {
      await container?.stop();
    }
  }
});
