# @tslock/dynamodb

> TSLock provider backed by Amazon [DynamoDB](https://aws.amazon.com/dynamodb/).

A [TSLock](../../README.md) provider that implements `LockProvider` directly using `UpdateItem` with a `ConditionExpression`. The condition asserts the record is absent or expired, so acquisition is atomic in a single round-trip.

## Installation

```bash
pnpm add @tslock/core @tslock/dynamodb @aws-sdk/client-dynamodb
```

## Setup

Create a table with a string partition key (or a composite string key):

```bash
aws dynamodb create-table \
  --table-name shedlock \
  --attribute-definitions AttributeName=_id,AttributeType=S \
  --key-schema AttributeName=_id,KeyType=HASH \
  --billing-mode PAY_PER_REQUEST
```

Partition and sort key values are stored as strings. If a composite key is used, the configured sort-key value is one shared discriminator for every lock name.

The default provider needs only `dynamodb:UpdateItem` on the lock table. If `resolveAmbiguousAcquire` is enabled, the IAM policy also needs `dynamodb:GetItem` on the same table.

### TTL and global tables

- TTL is not how a TSLock lock expires. Lock validity comes from the stored `lockUntil` deadline, and TTL deletion is eventual.
- Keep TTL disabled if the additive `version` or `fence` attributes are ever used for exclusion.
- DynamoDB global tables are outside the correctness claim. Multi-region eventual consistency uses last-writer-wins and can admit two conditional writes. Multi-region strong consistency still does not support the transaction APIs needed for fenced writes. The provider does not probe for either topology.

## Usage

```typescript
import { createLockConfig, DefaultLockingTaskExecutor } from '@tslock/core';
import { DynamoDBLockProvider } from '@tslock/dynamodb';

const provider = new DynamoDBLockProvider({ tableName: 'shedlock' });
const executor = new DefaultLockingTaskExecutor(provider);

await executor.executeWithLock(
  () => myScheduledTask(),
  createLockConfig({ name: 'my-task', lockAtMostFor: '5m', lockAtLeastFor: '1m' }),
);
```

## Configuration

`new DynamoDBLockProvider(options)` accepts:

| Option                     | Default                  | Description                                                                                                                   |
| -------------------------- | ------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `tableName`                | — (required)             | The DynamoDB table name.                                                                                                      |
| `client`                   | `new DynamoDBClient({})` | A `DynamoDBClient` instance (override for custom region/credentials).                                                         |
| `partitionKey`             | `'_id'`                  | The string partition key attribute name.                                                                                      |
| `sortKey`                  | `undefined`              | `{ name, value }` if your table uses a composite string key.                                                                  |
| `lockedBy`                 | `Utils.getHostname()`    | Owner value written to `lockedBy` and used by extend/unlock conditions.                                                       |
| `resolveAmbiguousAcquire`  | `false`                  | Resolve ambiguous write outcomes with a consistent `GetItem` read-back that checks this attempt's `writer` nonce.             |
| `rejectIfExpiredOnArrival` | `false`                  | Return `undefined` and leave the row when a successful acquire/extend deadline is already at or before `ClockProvider.now()`. |
| `requestTimeoutMs`         | unset                    | Request timeout applied to a provider-created client. Ignored when `client` is supplied.                                      |

### Additive metadata

Every successful acquire, extend, and unlock stores a fresh 64-bit hex `writer` nonce. Acquire also `ADD`s 1 to `version` and `fence`; extend and unlock `ADD` 1 to `version` only. The condition remains on `lockUntil` and `lockedBy` and ignores these attributes, so existing items that lack them still work and can still be acquired, extended, and unlocked.

`version` and `fence` are not exposed on `SimpleLock` or the provider. Do not expose `fence` as a fencing token until every writer on the table increments it, and until lock items are never deleted, the table is not recreated, and restores cannot roll it backward.

### Ambiguous acquire read-back

When `resolveAmbiguousAcquire` is enabled, a `ConditionalCheckFailedException`, timeout (`TimeoutError`), HTTP 5xx, or post-dispatch transport failure triggers a consistent `GetItem`. The lock is returned only if the item still carries this attempt's nonce.

- Throttling, authorization, validation, cancellation (`AbortError`), and known pre-dispatch failures stay thrown with no read-back.
- Extend follows the same read-back rules. Unlock resolves when a read-back shows its nonce landed; otherwise an ambiguous error is rethrown. A condition failure on unlock remains swallowed.
- `rejectIfExpiredOnArrival` also applies to a read-back match: an expired match returns `undefined` and leaves the row. With the option off, a nonce match can still return a lock after its deadline.
- Enable this option only when every writer on the table replaces `writer` on every successful acquire, extend, and unlock, or when the table is used only by builds that do. A legacy writer can leave the previous nonce in place and make a delayed read-back return a second lock.

The default path does not read the item back. A lost success response can surface as an error or as `undefined` while the write exists. There is no `AbortSignal` on `lock()`, so an in-flight write can land after the caller stops waiting.

## Integration tests

The shared extensible-lock and fuzz contracts run against an ephemeral DynamoDB Local container:

```bash
pnpm --filter @tslock/dynamodb test:integration
```

Docker is required for this suite.

> **Lock-name safety:** Lock names must be non-empty, contain no control characters, and be at most 1024 UTF-8 bytes.

## Requirements

- Node.js >= 24
- Peer: `@aws-sdk/client-dynamodb`

## License

Apache 2.0 — see [LICENSE](../../LICENSE) for details.
