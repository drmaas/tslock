import { randomBytes } from 'node:crypto';
import type { AttributeValue, DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { ConditionalCheckFailedException, GetItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import {
  ClockProvider,
  DelegatingSimpleLock,
  type LockConfiguration,
  lockAtMostUntil,
  type SimpleLock,
  Utils,
  unlockTime,
} from '@tslock/core';

export interface DynamoDBAccessorOptions {
  lockedBy?: string;
  resolveAmbiguousAcquire?: boolean;
  rejectIfExpiredOnArrival?: boolean;
}

const THROTTLING_ERROR_NAMES = new Set([
  'ProvisionedThroughputExceededException',
  'RequestLimitExceeded',
  'ThrottlingException',
  'TooManyRequestsException',
]);

const NON_AMBIGUOUS_ERROR_NAMES = new Set([
  'AccessDeniedException',
  'UnrecognizedClientException',
  'InvalidSignatureException',
  'ValidationException',
  'ResourceNotFoundException',
  'CredentialsProviderError',
  'ExpiredTokenException',
  'MissingAuthenticationTokenException',
  'IncompleteSignatureException',
  'InvalidClientTokenId',
  'SerializationException',
  'AbortError',
]);

const AMBIGUOUS_TRANSPORT_CODES = new Set([
  'ECONNRESET',
  'EPIPE',
  'ECONNABORTED',
  'ETIMEDOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_CLOSED',
  'UND_ERR_ABORTED',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
]);

const AMBIGUOUS_ERROR_NAMES = new Set([
  'TimeoutError',
  'RequestTimeout',
  'RequestTimeoutException',
  'InternalServerError',
  'InternalServerErrorException',
  'ServiceUnavailable',
  'ServiceUnavailableException',
]);

function errorName(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const record = error as { name?: unknown; code?: unknown };
  if (typeof record.name === 'string') return record.name;
  if (typeof record.code === 'string') return record.code;
  return undefined;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const record = error as { code?: unknown; errno?: unknown; cause?: unknown };
  if (typeof record.code === 'string') return record.code;
  if (typeof record.errno === 'string') return record.errno;
  if (record.cause !== undefined && record.cause !== error) return errorCode(record.cause);
  return undefined;
}

function httpStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const record = error as { $metadata?: { httpStatusCode?: unknown }; statusCode?: unknown };
  if (typeof record.$metadata?.httpStatusCode === 'number') return record.$metadata.httpStatusCode;
  if (typeof record.statusCode === 'number') return record.statusCode;
  return undefined;
}

function isThrottling(error: unknown): boolean {
  const name = errorName(error);
  if (name !== undefined && THROTTLING_ERROR_NAMES.has(name)) return true;
  const code = errorCode(error);
  if (code !== undefined && THROTTLING_ERROR_NAMES.has(code)) return true;
  return httpStatus(error) === 429;
}

function isAmbiguousFailure(error: unknown): boolean {
  if (isThrottling(error)) return false;
  const name = errorName(error);
  if (name !== undefined && NON_AMBIGUOUS_ERROR_NAMES.has(name)) return false;
  const status = httpStatus(error);
  if (status !== undefined) {
    if (status === 408) return true;
    return status >= 500 && status <= 599;
  }
  if (name !== undefined && AMBIGUOUS_ERROR_NAMES.has(name)) return true;
  const code = errorCode(error);
  return code !== undefined && AMBIGUOUS_TRANSPORT_CODES.has(code);
}

function isConditionalCheckFailed(error: unknown): boolean {
  if (error instanceof ConditionalCheckFailedException) return true;
  return errorName(error) === 'ConditionalCheckFailedException';
}

export class DynamoDBAccessor {
  private readonly lockedBy: string;
  private readonly resolveAmbiguousAcquire: boolean;
  private readonly rejectIfExpiredOnArrival: boolean;

  constructor(
    private readonly client: DynamoDBClient,
    private readonly tableName: string,
    private readonly partitionKey: string,
    private readonly sortKey?: { name: string; value: string },
    options: DynamoDBAccessorOptions = {},
  ) {
    this.lockedBy = options.lockedBy ?? Utils.getHostname();
    this.resolveAmbiguousAcquire = options.resolveAmbiguousAcquire ?? false;
    this.rejectIfExpiredOnArrival = options.rejectIfExpiredOnArrival ?? false;
  }

  private buildKey(name: string): Record<string, { S: string }> {
    const key: Record<string, { S: string }> = { [this.partitionKey]: { S: name } };
    if (this.sortKey) {
      key[this.sortKey.name] = { S: this.sortKey.value };
    }
    return key;
  }

  private mintWriterNonce(): string {
    return randomBytes(8).toString('hex');
  }

  private isExpired(lockUntilIso: string): boolean {
    return lockUntilIso <= Utils.toIsoString(ClockProvider.now());
  }

  private async readItem(name: string): Promise<Record<string, AttributeValue> | undefined> {
    const result = await this.client.send(
      new GetItemCommand({
        TableName: this.tableName,
        Key: this.buildKey(name),
        ConsistentRead: true,
      }),
    );
    return result.Item;
  }

  private async readBackLock(
    config: LockConfiguration,
    writer: string,
  ): Promise<{ matched: boolean; lock?: SimpleLock }> {
    const item = await this.readItem(config.name);
    if (item?.writer?.S !== writer) return { matched: false };
    if (this.rejectIfExpiredOnArrival) {
      const lockUntil = item.lockUntil?.S;
      if (lockUntil === undefined || this.isExpired(lockUntil)) return { matched: true };
    }
    return { matched: true, lock: new DelegatingSimpleLock(config, this) };
  }

  private async readBackWriter(name: string, writer: string): Promise<boolean> {
    const item = await this.readItem(name);
    return item?.writer?.S === writer;
  }

  async lock(config: LockConfiguration): Promise<SimpleLock | undefined> {
    const now = ClockProvider.now();
    const isoNow = Utils.toIsoString(now);
    const isoLockAtMostUntil = Utils.toIsoString(lockAtMostUntil(config));
    const writer = this.mintWriterNonce();

    try {
      await this.client.send(
        new UpdateItemCommand({
          TableName: this.tableName,
          Key: this.buildKey(config.name),
          UpdateExpression:
            'SET lockUntil = :lockUntil, lockedAt = :lockedAt, lockedBy = :lockedBy, #writer = :writer ADD #version :one, #fence :one',
          ConditionExpression: 'lockUntil <= :lockedAt OR attribute_not_exists(lockUntil)',
          ExpressionAttributeNames: {
            '#writer': 'writer',
            '#version': 'version',
            '#fence': 'fence',
          },
          ExpressionAttributeValues: {
            ':lockUntil': { S: isoLockAtMostUntil },
            ':lockedAt': { S: isoNow },
            ':lockedBy': { S: this.lockedBy },
            ':writer': { S: writer },
            ':one': { N: '1' },
          },
        }),
      );
      if (this.rejectIfExpiredOnArrival && this.isExpired(isoLockAtMostUntil)) return undefined;
      return new DelegatingSimpleLock(config, this);
    } catch (e) {
      if (isConditionalCheckFailed(e)) {
        if (!this.resolveAmbiguousAcquire) return undefined;
        const readBack = await this.readBackLock(config, writer);
        return readBack.lock;
      }
      if (this.resolveAmbiguousAcquire && isAmbiguousFailure(e)) {
        const readBack = await this.readBackLock(config, writer);
        if (readBack.matched) return readBack.lock;
      }
      throw e;
    }
  }

  async extend(config: LockConfiguration, previousLockAtMostUntil?: number): Promise<SimpleLock | undefined> {
    if (previousLockAtMostUntil === undefined) return undefined;
    const now = ClockProvider.now();
    const isoNow = Utils.toIsoString(now);
    const isoNewLockAtMostUntil = Utils.toIsoString(lockAtMostUntil(config));
    const writer = this.mintWriterNonce();

    try {
      await this.client.send(
        new UpdateItemCommand({
          TableName: this.tableName,
          Key: this.buildKey(config.name),
          UpdateExpression: 'SET lockUntil = :lockUntil, #writer = :writer ADD #version :one',
          ConditionExpression: 'lockedBy = :lockedBy AND lockUntil = :expectedLockUntil AND lockUntil > :now',
          ExpressionAttributeNames: {
            '#writer': 'writer',
            '#version': 'version',
          },
          ExpressionAttributeValues: {
            ':lockUntil': { S: isoNewLockAtMostUntil },
            ':lockedBy': { S: this.lockedBy },
            ':expectedLockUntil': { S: Utils.toIsoString(previousLockAtMostUntil) },
            ':now': { S: isoNow },
            ':writer': { S: writer },
            ':one': { N: '1' },
          },
        }),
      );
      if (this.rejectIfExpiredOnArrival && this.isExpired(isoNewLockAtMostUntil)) return undefined;
      return new DelegatingSimpleLock(config, this);
    } catch (e) {
      if (isConditionalCheckFailed(e)) {
        if (!this.resolveAmbiguousAcquire) return undefined;
        const readBack = await this.readBackLock(config, writer);
        return readBack.lock;
      }
      if (this.resolveAmbiguousAcquire && isAmbiguousFailure(e)) {
        const readBack = await this.readBackLock(config, writer);
        if (readBack.matched) return readBack.lock;
      }
      throw e;
    }
  }

  async unlock(config: LockConfiguration): Promise<void> {
    const isoUnlock = Utils.toIsoString(unlockTime(config));
    const writer = this.mintWriterNonce();

    try {
      await this.client.send(
        new UpdateItemCommand({
          TableName: this.tableName,
          Key: this.buildKey(config.name),
          UpdateExpression: 'SET lockUntil = :unlockTime, #writer = :writer ADD #version :one',
          ConditionExpression: 'lockedBy = :lockedBy AND lockUntil = :expectedLockUntil',
          ExpressionAttributeNames: {
            '#writer': 'writer',
            '#version': 'version',
          },
          ExpressionAttributeValues: {
            ':unlockTime': { S: isoUnlock },
            ':lockedBy': { S: this.lockedBy },
            ':expectedLockUntil': { S: Utils.toIsoString(lockAtMostUntil(config)) },
            ':writer': { S: writer },
            ':one': { N: '1' },
          },
        }),
      );
    } catch (e) {
      if (isConditionalCheckFailed(e)) return;
      if (this.resolveAmbiguousAcquire && isAmbiguousFailure(e)) {
        if (await this.readBackWriter(config.name, writer)) return;
      }
      throw e;
    }
  }
}
