import { DsqlSigner } from '@aws-sdk/dsql-signer';
import {
  AbstractSimpleLock,
  ClockProvider,
  type ExtensibleLockProvider,
  extensibleLockProvider,
  type LockConfiguration,
  LockException,
  LockRecordRegistry,
  lockAtMostUntil,
  type SimpleLock,
} from '@tslock/core';
import { createSqlStatementsSource } from '@tslock/sql-support';
import { Pool } from 'pg';
import { type DsqlLockProviderOptions, resolveDsqlConfiguration } from './dsql-configuration.js';
import { DsqlConnection } from './dsql-connection.js';
import { DsqlStorageAccessor } from './dsql-storage-accessor.js';
import { DsqlTokenProvider } from './dsql-token-provider.js';

const TOKEN_LIFETIME_SECONDS = 15 * 60;

class DsqlLock extends AbstractSimpleLock {
  constructor(
    config: LockConfiguration,
    private readonly accessor: DsqlStorageAccessor,
    private readonly rejectIfExpiredOnArrival: boolean,
  ) {
    super(config);
  }

  protected override async doUnlock(): Promise<void> {
    await this.accessor.unlock(this.config);
  }

  protected override async doExtend(newConfig: LockConfiguration): Promise<SimpleLock | undefined> {
    const effectiveConfig = await this.accessor.extendWithConfig(newConfig, lockAtMostUntil(this.config));
    if (!effectiveConfig) return undefined;
    if (this.rejectIfExpiredOnArrival && lockAtMostUntil(effectiveConfig) <= ClockProvider.now()) return undefined;
    return new DsqlLock(effectiveConfig, this.accessor, this.rejectIfExpiredOnArrival);
  }
}

export class DsqlLockProvider implements ExtensibleLockProvider {
  readonly [extensibleLockProvider]: true = true;

  private readonly accessor: DsqlStorageAccessor;
  private readonly registry = new LockRecordRegistry();
  private readonly rejectIfExpiredOnArrival: boolean;
  private readonly pool: Pool;
  private readonly ownsPool: boolean;

  constructor(options: DsqlLockProviderOptions) {
    const configuration = resolveDsqlConfiguration(options);
    this.pool = configuration.pool ?? this.createPool(configuration);
    this.ownsPool = configuration.ownsPool;
    this.accessor = new DsqlStorageAccessor(
      new DsqlConnection(this.pool),
      createSqlStatementsSource(configuration.sqlConfiguration),
      configuration.retry,
    );
    this.rejectIfExpiredOnArrival = configuration.rejectIfExpiredOnArrival;
  }

  private createPool(configuration: ReturnType<typeof resolveDsqlConfiguration>): Pool {
    if (!configuration.hostname || !configuration.region) {
      throw new LockException('DsqlConfiguration: hostname and region are required when no pool is supplied');
    }
    const signer = new DsqlSigner({
      hostname: configuration.hostname,
      region: configuration.region,
      expiresIn: TOKEN_LIFETIME_SECONDS,
    });
    const tokenProvider = new DsqlTokenProvider({ signer });
    return new Pool({
      host: configuration.hostname,
      port: configuration.port,
      database: 'postgres',
      user: configuration.role,
      ssl: { rejectUnauthorized: true },
      password: () => tokenProvider.getToken(),
      ...(configuration.statementTimeoutMs === undefined
        ? {}
        : { statement_timeout: configuration.statementTimeoutMs }),
    });
  }

  async lock(config: LockConfiguration): Promise<SimpleLock | undefined> {
    if (!this.registry.lockRecordRecentlyCreated(config.name)) {
      const inserted = await this.accessor.insertRecordAttempt(config);
      this.registry.addRecord(config.name);
      if (inserted.acquired) {
        return this.lockIfAlive(inserted.config);
      }
    }

    try {
      const updated = await this.accessor.updateRecordAttempt(config);
      if (updated.acquired) {
        return this.lockIfAlive(updated.config);
      }
      return undefined;
    } catch (error) {
      this.registry.clearCache(config.name);
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.ownsPool) {
      await this.pool.end();
    }
  }

  private lockIfAlive(config: LockConfiguration): SimpleLock | undefined {
    if (this.rejectIfExpiredOnArrival && lockAtMostUntil(config) <= ClockProvider.now()) {
      return undefined;
    }
    return new DsqlLock(config, this.accessor, this.rejectIfExpiredOnArrival);
  }
}
