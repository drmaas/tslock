import type { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { LockException, Utils } from '@tslock/core';

export interface DynamoDBLockProviderOptions {
  client?: DynamoDBClient;
  tableName: string;
  partitionKey?: string;
  sortKey?: { name: string; value: string };
  lockedBy?: string;
  resolveAmbiguousAcquire?: boolean;
  rejectIfExpiredOnArrival?: boolean;
  requestTimeoutMs?: number;
}

export interface ResolvedOptions {
  tableName: string;
  partitionKey: string;
  sortKey?: { name: string; value: string };
  lockedBy: string;
  resolveAmbiguousAcquire: boolean;
  rejectIfExpiredOnArrival: boolean;
  requestTimeoutMs?: number;
}

export function validateOptions(options: DynamoDBLockProviderOptions): ResolvedOptions {
  if (!options.tableName) throw new LockException('DynamoDBConfiguration: tableName is required');
  const requestTimeoutMs = options.requestTimeoutMs;
  if (requestTimeoutMs !== undefined && (!Number.isFinite(requestTimeoutMs) || requestTimeoutMs <= 0)) {
    throw new LockException('DynamoDBConfiguration: requestTimeoutMs must be a positive number');
  }
  return {
    tableName: options.tableName,
    partitionKey: options.partitionKey ?? '_id',
    sortKey: options.sortKey,
    lockedBy: options.lockedBy ?? Utils.getHostname(),
    resolveAmbiguousAcquire: options.resolveAmbiguousAcquire ?? false,
    rejectIfExpiredOnArrival: options.rejectIfExpiredOnArrival ?? false,
    requestTimeoutMs,
  };
}
