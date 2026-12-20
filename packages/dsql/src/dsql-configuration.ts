import { LockException, validateIdentifier } from '@tslock/core';
import { type ColumnNames, DatabaseProduct, SqlConfiguration } from '@tslock/sql-support';
import type { Pool } from 'pg';

export interface DsqlRetryOptions {
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  maxElapsedMs?: number;
}

export interface ResolvedDsqlRetryOptions {
  readonly maxAttempts: number;
  readonly baseDelayMs: number;
  readonly maxDelayMs: number;
  readonly maxElapsedMs: number;
}

export interface DsqlLockProviderOptions {
  role: string;
  hostname?: string;
  region?: string;
  port?: number;
  pool?: Pool;
  tableName?: string;
  columnNames?: Partial<ColumnNames>;
  lockedByValue?: string;
  retry?: DsqlRetryOptions;
  statementTimeoutMs?: number;
  rejectIfExpiredOnArrival?: boolean;
}

export interface ResolvedDsqlConfiguration {
  readonly role: string;
  readonly hostname: string | undefined;
  readonly region: string | undefined;
  readonly port: number;
  readonly pool: Pool | undefined;
  readonly sqlConfiguration: SqlConfiguration;
  readonly retry: ResolvedDsqlRetryOptions;
  readonly statementTimeoutMs: number | undefined;
  readonly rejectIfExpiredOnArrival: boolean;
  readonly ownsPool: boolean;
}

function validateIdentifierValue(value: string | undefined, label: string): void {
  if (value !== undefined) validateIdentifier(value, label);
}

export const DEFAULT_DSQL_RETRY: ResolvedDsqlRetryOptions = {
  maxAttempts: 5,
  baseDelayMs: 50,
  maxDelayMs: 1000,
  maxElapsedMs: 5000,
};

function requireText(value: string | undefined, name: string): string {
  const trimmed = value?.trim();
  if (!trimmed) throw new LockException(`DsqlConfiguration: ${name} is required`);
  return trimmed;
}

function optionalText(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function numericOption(
  value: number | undefined,
  fallback: number,
  name: string,
  options: { min: number; integer?: boolean },
): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < options.min || (options.integer && !Number.isInteger(value))) {
    throw new LockException(`DsqlConfiguration: ${name} is invalid`);
  }
  return value;
}

export function resolveDsqlConfiguration(options: DsqlLockProviderOptions): ResolvedDsqlConfiguration {
  const role = requireText(options.role, 'role');
  if (role.toLowerCase() === 'admin') {
    throw new LockException('DsqlConfiguration: the admin role is not allowed; use a dedicated runtime role');
  }

  const hostname = optionalText(options.hostname);
  const region = optionalText(options.region);
  if (!options.pool) {
    if (!hostname) throw new LockException('DsqlConfiguration: hostname is required');
    if (!region) throw new LockException('DsqlConfiguration: region is required');
  }

  const port = numericOption(options.port, 5432, 'port', { min: 1, integer: true });
  if (port > 65535) throw new LockException('DsqlConfiguration: port is invalid');

  const statementTimeoutMs =
    options.statementTimeoutMs === undefined
      ? undefined
      : numericOption(options.statementTimeoutMs, 0, 'statementTimeoutMs', { min: 1, integer: true });

  const retry: ResolvedDsqlRetryOptions = Object.freeze({
    maxAttempts: numericOption(options.retry?.maxAttempts, DEFAULT_DSQL_RETRY.maxAttempts, 'retry.maxAttempts', {
      min: 1,
      integer: true,
    }),
    baseDelayMs: numericOption(options.retry?.baseDelayMs, DEFAULT_DSQL_RETRY.baseDelayMs, 'retry.baseDelayMs', {
      min: 0,
    }),
    maxDelayMs: numericOption(options.retry?.maxDelayMs, DEFAULT_DSQL_RETRY.maxDelayMs, 'retry.maxDelayMs', {
      min: 0,
    }),
    maxElapsedMs: numericOption(options.retry?.maxElapsedMs, DEFAULT_DSQL_RETRY.maxElapsedMs, 'retry.maxElapsedMs', {
      min: 0,
    }),
  });

  validateIdentifierValue(options.tableName, 'tableName');
  validateIdentifierValue(options.columnNames?.name, 'columnNames.name');
  validateIdentifierValue(options.columnNames?.lockUntil, 'columnNames.lockUntil');
  validateIdentifierValue(options.columnNames?.lockedAt, 'columnNames.lockedAt');
  validateIdentifierValue(options.columnNames?.lockedBy, 'columnNames.lockedBy');

  const sqlConfiguration = new SqlConfiguration({
    databaseProduct: DatabaseProduct.POSTGRES,
    tableName: options.tableName,
    columnNames: options.columnNames,
    lockedByValue: options.lockedByValue,
  });

  return Object.freeze({
    role,
    hostname,
    region,
    port,
    pool: options.pool,
    sqlConfiguration,
    retry,
    statementTimeoutMs,
    rejectIfExpiredOnArrival: options.rejectIfExpiredOnArrival ?? true,
    ownsPool: options.pool === undefined,
  });
}
