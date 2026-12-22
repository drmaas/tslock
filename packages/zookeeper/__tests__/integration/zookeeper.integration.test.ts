import { randomUUID } from 'node:crypto';
import { fuzzTests, lockProviderIntegrationTests } from '@tslock/test-support';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll } from 'vitest';
import ZooKeeper from 'zookeeper';
import { createZooKeeperLockProvider } from '../../src/zookeeper-lock-provider.js';
import type { ZooKeeperClient } from '../../src/zookeeper-types.js';

let container: StartedTestContainer | undefined;
let client: ZooKeeper | undefined;
let provider: ReturnType<typeof createZooKeeperLockProvider> | undefined;

beforeAll(async () => {
  container = await new GenericContainer('zookeeper:3.9')
    .withExposedPorts(2181)
    .withWaitStrategy(Wait.forListeningPorts())
    .withStartupTimeout(120_000)
    .start();
  try {
    const zkClient = new ZooKeeper({
      connect: `${container.getHost()}:${container.getMappedPort(2181)}`,
      timeout: 15_000,
    });
    client = zkClient;
    await new Promise<void>((resolve, reject) => {
      zkClient.connect({}, (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
    provider = createZooKeeperLockProvider(zkClient as unknown as ZooKeeperClient, {
      basePath: `/shedlock-${randomUUID()}`,
    });
  } catch (error) {
    client?.close();
    await container.stop().catch(() => undefined);
    client = undefined;
    container = undefined;
    throw error;
  }
}, 120_000);

const getProvider = async () => {
  if (!provider) throw new Error('ZooKeeper integration provider was not initialized');
  return provider;
};

lockProviderIntegrationTests(getProvider);
fuzzTests(getProvider);

afterAll(async () => {
  try {
    client?.close();
  } finally {
    await container?.stop();
  }
});
