import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  type ExtensibleLockProvider,
  extensibleLockProvider,
  type LockConfiguration,
  type SimpleLock,
} from '@tslock/core';
import { DynamoDBAccessor } from './dynamodb-accessor.js';
import { type DynamoDBLockProviderOptions, validateOptions } from './dynamodb-lock-provider-options.js';

export class DynamoDBLockProvider implements ExtensibleLockProvider {
  readonly [extensibleLockProvider]: true = true;

  private readonly accessor: DynamoDBAccessor;

  constructor(options: DynamoDBLockProviderOptions) {
    const opts = validateOptions(options);
    const client =
      options.client ??
      new DynamoDBClient(
        opts.requestTimeoutMs === undefined ? {} : { requestHandler: { requestTimeout: opts.requestTimeoutMs } },
      );
    this.accessor = new DynamoDBAccessor(client, opts.tableName, opts.partitionKey, opts.sortKey, {
      lockedBy: opts.lockedBy,
      resolveAmbiguousAcquire: opts.resolveAmbiguousAcquire,
      rejectIfExpiredOnArrival: opts.rejectIfExpiredOnArrival,
    });
  }

  async lock(config: LockConfiguration): Promise<SimpleLock | undefined> {
    return this.accessor.lock(config);
  }
}
