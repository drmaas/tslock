import { AbstractStorageAccessor, ClockProvider, type LockConfiguration } from '@tslock/core';
import type { SqlStatementsSource } from '@tslock/sql-support';
import { DEFAULT_DSQL_RETRY, type ResolvedDsqlRetryOptions } from './dsql-configuration.js';
import { type DsqlQueryConnection, isDuplicateKeyError, isSerializationFailure } from './dsql-connection.js';

export interface DsqlAttemptResult {
  readonly acquired: boolean;
  readonly config: LockConfiguration;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class DsqlStorageAccessor extends AbstractStorageAccessor {
  private readonly retry: ResolvedDsqlRetryOptions;

  constructor(
    private readonly connection: DsqlQueryConnection,
    private readonly statementsSource: SqlStatementsSource,
    retry?: ResolvedDsqlRetryOptions,
  ) {
    super();
    this.retry = retry ?? DEFAULT_DSQL_RETRY;
  }

  async insertRecordAttempt(config: LockConfiguration): Promise<DsqlAttemptResult> {
    const sql = this.statementsSource.getInsertStatement();
    return this.withRetry(async () => {
      const attemptConfig = this.recomputeConfig(config);
      const params = this.statementsSource.params(attemptConfig);
      try {
        const result = await this.connection.query(sql, params);
        return { acquired: result.affectedRows > 0, config: attemptConfig };
      } catch (error) {
        if (isDuplicateKeyError(error)) return { acquired: false, config: attemptConfig };
        throw error;
      }
    });
  }

  async insertRecord(config: LockConfiguration): Promise<boolean> {
    return (await this.insertRecordAttempt(config)).acquired;
  }

  async updateRecordAttempt(config: LockConfiguration): Promise<DsqlAttemptResult> {
    const sql = this.statementsSource.getUpdateStatement();
    return this.withRetry(async () => {
      const attemptConfig = this.recomputeConfig(config);
      const params = this.statementsSource.params(attemptConfig);
      const result = await this.connection.query(sql, params);
      return { acquired: result.affectedRows > 0, config: attemptConfig };
    });
  }

  async updateRecord(config: LockConfiguration): Promise<boolean> {
    return (await this.updateRecordAttempt(config)).acquired;
  }

  async unlock(config: LockConfiguration): Promise<void> {
    const sql = this.statementsSource.getUnlockStatement();
    await this.withRetry(async () => {
      const params = this.statementsSource.params(config);
      await this.connection.query(sql, params);
    });
  }

  async extendWithConfig(
    config: LockConfiguration,
    previousLockAtMostUntil?: number,
  ): Promise<LockConfiguration | undefined> {
    if (previousLockAtMostUntil === undefined) return undefined;
    const sql = this.statementsSource.getExtendStatement();
    return this.withRetry(async () => {
      const attemptConfig = this.recomputeConfig(config);
      const params = this.statementsSource.params(attemptConfig, previousLockAtMostUntil);
      const result = await this.connection.query(sql, params);
      return result.affectedRows > 0 ? attemptConfig : undefined;
    });
  }

  async extend(config: LockConfiguration, previousLockAtMostUntil?: number): Promise<boolean> {
    return (await this.extendWithConfig(config, previousLockAtMostUntil)) !== undefined;
  }

  private recomputeConfig(config: LockConfiguration): LockConfiguration {
    return {
      name: config.name,
      lockAtMostFor: config.lockAtMostFor,
      lockAtLeastFor: config.lockAtLeastFor,
      createdAt: ClockProvider.now(),
    };
  }

  private async withRetry<T>(operation: () => Promise<T>): Promise<T> {
    const startedAt = Date.now();
    let attempt = 1;

    while (true) {
      try {
        return await operation();
      } catch (error) {
        if (!isSerializationFailure(error) || attempt >= this.retry.maxAttempts) throw error;

        const elapsed = Date.now() - startedAt;
        if (elapsed >= this.retry.maxElapsedMs) throw error;

        const cap = Math.min(this.retry.maxDelayMs, this.retry.baseDelayMs * 2 ** (attempt - 1));
        const delay = Math.random() * cap;
        if (elapsed + delay > this.retry.maxElapsedMs) throw error;
        if (delay > 0) await sleep(delay);
        attempt += 1;
      }
    }
  }
}
