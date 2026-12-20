import { LockException } from '@tslock/core';
import type { Pool } from 'pg';
import { describe, expect, it } from 'vitest';
import { resolveDsqlConfiguration } from '../src/dsql-configuration.js';

describe('resolveDsqlConfiguration', () => {
  it('returns defaults for a runtime role and cluster endpoint', () => {
    const configuration = resolveDsqlConfiguration({
      role: ' tslock_runtime ',
      hostname: ' cluster.dsql.us-east-1.on.aws ',
      region: ' us-east-1 ',
    });
    expect(configuration.role).toBe('tslock_runtime');
    expect(configuration.hostname).toBe('cluster.dsql.us-east-1.on.aws');
    expect(configuration.region).toBe('us-east-1');
    expect(configuration.port).toBe(5432);
    expect(configuration.pool).toBeUndefined();
    expect(configuration.ownsPool).toBe(true);
    expect(configuration.rejectIfExpiredOnArrival).toBe(true);
    expect(configuration.statementTimeoutMs).toBeUndefined();
    expect(configuration.retry).toEqual({
      maxAttempts: 5,
      baseDelayMs: 50,
      maxDelayMs: 1000,
      maxElapsedMs: 5000,
    });
    expect(configuration.sqlConfiguration.tableName).toBe('shedlock');
    expect(configuration.sqlConfiguration.databaseProduct).toBe('POSTGRES');
  });

  it('refuses the admin role case-insensitively after trimming', () => {
    expect(() =>
      resolveDsqlConfiguration({
        role: ' Admin ',
        hostname: 'cluster.dsql.us-east-1.on.aws',
        region: 'us-east-1',
      }),
    ).toThrow(LockException);
  });

  it('requires role, hostname, and region without a pool', () => {
    expect(() => resolveDsqlConfiguration({ role: '', hostname: 'cluster', region: 'us-east-1' })).toThrow(
      LockException,
    );
    expect(() => resolveDsqlConfiguration({ role: 'worker', region: 'us-east-1' })).toThrow(LockException);
    expect(() => resolveDsqlConfiguration({ role: 'worker', hostname: 'cluster' })).toThrow(LockException);
  });

  it('allows a custom pool without hostname or region', () => {
    const pool = {} as Pool;
    const configuration = resolveDsqlConfiguration({ role: 'worker', pool });
    expect(configuration.pool).toBe(pool);
    expect(configuration.ownsPool).toBe(false);
    expect(configuration.hostname).toBeUndefined();
  });

  it('merges table, column, owner, and flag options', () => {
    const configuration = resolveDsqlConfiguration({
      role: 'worker',
      pool: {} as Pool,
      tableName: 'locks',
      columnNames: { name: 'lock_name' },
      lockedByValue: 'worker-a',
      rejectIfExpiredOnArrival: false,
      statementTimeoutMs: 2500,
      retry: { maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 20, maxElapsedMs: 30 },
    });
    expect(configuration.sqlConfiguration.tableName).toBe('locks');
    expect(configuration.sqlConfiguration.columnNames.name).toBe('lock_name');
    expect(configuration.sqlConfiguration.columnNames.lockUntil).toBe('lockUntil');
    expect(configuration.sqlConfiguration.lockedByValue).toBe('worker-a');
    expect(configuration.rejectIfExpiredOnArrival).toBe(false);
    expect(configuration.statementTimeoutMs).toBe(2500);
    expect(configuration.retry).toEqual({ maxAttempts: 3, baseDelayMs: 10, maxDelayMs: 20, maxElapsedMs: 30 });
  });

  it('rejects invalid options', () => {
    expect(() => resolveDsqlConfiguration({ role: 'worker', pool: {} as Pool, port: 0 })).toThrow(LockException);
    expect(() => resolveDsqlConfiguration({ role: 'worker', pool: {} as Pool, port: 70000 })).toThrow(LockException);
    expect(() => resolveDsqlConfiguration({ role: 'worker', pool: {} as Pool, statementTimeoutMs: 0 })).toThrow(
      LockException,
    );
    expect(() => resolveDsqlConfiguration({ role: 'worker', pool: {} as Pool, retry: { maxAttempts: 0 } })).toThrow(
      LockException,
    );
    expect(() => resolveDsqlConfiguration({ role: 'worker', pool: {} as Pool, retry: { baseDelayMs: -1 } })).toThrow(
      LockException,
    );
    expect(() => resolveDsqlConfiguration({ role: 'worker', pool: {} as Pool, tableName: 'bad name' })).toThrow(
      LockException,
    );
  });
});
