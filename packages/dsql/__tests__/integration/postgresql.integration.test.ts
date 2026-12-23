import { randomUUID } from 'node:crypto';
import { PostgreSqlContainer } from '@testcontainers/postgresql';
import type { StorageBasedLockProvider } from '@tslock/core';
import { createSqlStatementsSource, DatabaseProduct, SqlConfiguration } from '@tslock/sql-support';
import { fuzzTests, storageBasedLockProviderIntegrationTests } from '@tslock/test-support';
import { Pool } from 'pg';
import { afterAll, beforeAll } from 'vitest';
import { DsqlConnection } from '../../src/dsql-connection.js';
import { DsqlLockProvider } from '../../src/dsql-lock-provider.js';
import { DsqlStorageAccessor } from '../../src/dsql-storage-accessor.js';

let container: Awaited<ReturnType<PostgreSqlContainer['start']>> | undefined;
let pool: Pool | undefined;
let provider: DsqlLockProvider | undefined;
let accessor: DsqlStorageAccessor | undefined;

beforeAll(async () => {
  container = await new PostgreSqlContainer('postgres:16-alpine')
    .withDatabase('postgres')
    .withUsername('tslock_runtime')
    .withPassword(randomUUID())
    .start();
  try {
    pool = new Pool({ connectionString: container.getConnectionUri() });
    await pool.query(`
      CREATE TABLE IF NOT EXISTS shedlock (
        name VARCHAR(255) PRIMARY KEY,
        lockUntil TIMESTAMP NOT NULL,
        lockedAt TIMESTAMP NOT NULL,
        lockedBy VARCHAR(255) NOT NULL
      )
    `);
    provider = new DsqlLockProvider({ role: 'tslock_runtime', pool });
    const configuration = new SqlConfiguration({ databaseProduct: DatabaseProduct.POSTGRES });
    accessor = new DsqlStorageAccessor(new DsqlConnection(pool), createSqlStatementsSource(configuration));
  } catch (error) {
    await pool?.end().catch(() => undefined);
    await container.stop().catch(() => undefined);
    pool = undefined;
    container = undefined;
    throw error;
  }
}, 300_000);

const getProvider = async () => {
  if (!provider) throw new Error('DSQL PostgreSQL integration provider was not initialized');
  return provider;
};

const getAccessor = async () => {
  if (!accessor) throw new Error('DSQL PostgreSQL integration accessor was not initialized');
  return accessor;
};

storageBasedLockProviderIntegrationTests(getProvider as unknown as () => Promise<StorageBasedLockProvider>, {
  getAccessor,
});
fuzzTests(getProvider);

afterAll(async () => {
  try {
    await provider?.close();
    await pool?.end();
  } finally {
    await container?.stop();
  }
});
