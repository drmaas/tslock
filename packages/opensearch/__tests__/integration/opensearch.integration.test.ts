import { Client } from '@opensearch-project/opensearch';
import { extensibleLockProviderIntegrationTests, fuzzTests } from '@tslock/test-support';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll } from 'vitest';
import { OpenSearchLockProvider } from '../../src/opensearch-lock-provider.js';

let container: StartedTestContainer | undefined;
let client: Client | undefined;
let provider: OpenSearchLockProvider | undefined;

beforeAll(async () => {
  container = await new GenericContainer('opensearchproject/opensearch:3.10.1')
    .withEnvironment({
      'discovery.type': 'single-node',
      DISABLE_SECURITY_PLUGIN: 'true',
      OPENSEARCH_JAVA_OPTS: '-Xms1g -Xmx1g',
    })
    .withExposedPorts(9200)
    .withWaitStrategy(Wait.forHttp('/', 9200).forStatusCode(200))
    .withStartupTimeout(180_000)
    .start();
  try {
    client = new Client({ node: `http://${container.getHost()}:${container.getMappedPort(9200)}` });
    provider = new OpenSearchLockProvider(client);
  } catch (error) {
    await client?.close().catch(() => undefined);
    await container.stop().catch(() => undefined);
    client = undefined;
    container = undefined;
    throw error;
  }
}, 180_000);

const getProvider = async () => {
  if (!provider) throw new Error('OpenSearch integration provider was not initialized');
  return provider;
};

extensibleLockProviderIntegrationTests(getProvider);
fuzzTests(getProvider);

afterAll(async () => {
  try {
    await client?.close();
  } finally {
    await container?.stop();
  }
});
