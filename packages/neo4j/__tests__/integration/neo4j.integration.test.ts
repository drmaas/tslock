import { extensibleLockProviderIntegrationTests, fuzzTests } from '@tslock/test-support';
import neo4j, { type Driver } from 'neo4j-driver';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll } from 'vitest';
import { createUniqueConstraint } from '../../src/constraint.js';
import { Neo4jLockProvider } from '../../src/neo4j-lock-provider.js';

const PASSWORD = 'tslock-password';

let container: StartedTestContainer | undefined;
let driver: Driver | undefined;
let provider: Neo4jLockProvider | undefined;

async function waitForNeo4j(driver: Driver): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      await driver.verifyConnectivity();
      return;
    } catch (error) {
      lastError = error;
      await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Neo4j did not become ready');
}

beforeAll(async () => {
  container = await new GenericContainer('neo4j:5')
    .withEnvironment({ NEO4J_AUTH: `neo4j/${PASSWORD}` })
    .withExposedPorts(7687)
    .withWaitStrategy(Wait.forListeningPorts())
    .withStartupTimeout(180_000)
    .start();
  try {
    driver = neo4j.driver(
      `bolt://${container.getHost()}:${container.getMappedPort(7687)}`,
      neo4j.auth.basic('neo4j', PASSWORD),
    );
    await waitForNeo4j(driver);
    await createUniqueConstraint(driver);
    provider = new Neo4jLockProvider(driver);
  } catch (error) {
    await driver?.close().catch(() => undefined);
    await container.stop().catch(() => undefined);
    driver = undefined;
    container = undefined;
    throw error;
  }
}, 180_000);

const getProvider = async () => {
  if (!provider) throw new Error('Neo4j integration provider was not initialized');
  return provider;
};

extensibleLockProviderIntegrationTests(getProvider);
fuzzTests(getProvider);

afterAll(async () => {
  try {
    await driver?.close();
  } finally {
    await container?.stop();
  }
});
