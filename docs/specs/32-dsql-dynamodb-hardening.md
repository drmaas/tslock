# Spec: Aurora DSQL provider and DynamoDB hardening

## Problem

TSLock has no Aurora DSQL provider. Its `@tslock/dynamodb` provider depends on wall-clock `lockUntil` comparisons, writes no monotonic metadata, and has no way to resolve an ambiguous write outcome. Issue [#214](https://github.com/drmaas/tslock/issues/214) proposes a DSQL provider and optional DynamoDB hardening, using `marcbrooker/lease-client` as a protocol reference only.

The design note in [docs/design/dsql-and-dynamodb-hardening.md](../design/dsql-and-dynamodb-hardening.md) records the mapping onto TSLock and the decisions in its section 8. All recommended decisions 1-18 are adopted for this spec.

## Goals

- Add `@tslock/dsql`, a wall-clock provider that passes the existing storage-based contract and fuzz suites.
- Add backward-compatible DynamoDB metadata and opt-in acquisition hardening.
- Add provider-local fault tests for lost responses, late-landing writes, cancellation, throttling, ambiguous errors, DSQL `40001`, and expiry on arrival.
- Document least-privilege IAM, DSQL setup, DynamoDB TTL and global-table limits, and the limits of the clock-free model.

## Non-Goals

- No change to `SimpleLock`, `LockAssert`, `LockExtender`, `KeepAliveLockProvider`, `ClockProvider`, or shared contracts in `@tslock/test-support`.
- No clock-free takeover, monotonic provider class, release flag, hold-window check, or wait inside `lock()`.
- No fenced writes or five-outcome write API.
- No `AbortSignal` on `lock()`.
- No fencing token exposure on `SimpleLock` or a provider type.
- No port of `lease-client` code or proofs.
- No release or publish.

## Part 1: `@tslock/dsql`

### Package shape

- New package `@tslock/dsql`. Do not add a `DatabaseProduct` enum value.
- Required peers: `@tslock/core`, `@tslock/sql-support`, `pg`, `@aws-sdk/dsql-signer`.
- Optional peer: `@types/pg`.
- Reuse `SqlConfiguration` with `DatabaseProduct.POSTGRES` and `createSqlStatementsSource` for the Postgres statement text. The package owns its connection, token handling, retry, and lock provider. It does not import another provider package.
- Dual ESM/CJS build with `tsup`, Vitest tests, package README, and repository metadata matching other providers.

### Public API

`DsqlLockProvider` implements `ExtensibleLockProvider` and accepts `DsqlLockProviderOptions`:

| Option                | Default            | Description                                                                                       |
| --------------------- | ------------------ | ------------------------------------------------------------------------------------------------- |
| `role`                | required           | Database role. Refused when it equals `admin`, case-insensitively after trimming.                 |
| `hostname`            | required without `pool` | Cluster endpoint hostname. Token is minted for this endpoint.                                |
| `region`              | required without `pool` | AWS region for the signer and peer endpoint.                                                 |
| `port`                | `5432`             | Cluster port.                                                                                     |
| `pool`                | created by provider | Advanced/custom `pg` pool for local tests or a custom connection setup. The provider does not end this pool. |
| `tableName`           | `'shedlock'`       | Lock table name, validated as an identifier.                                                      |
| `columnNames`         | SQL defaults       | Partial overrides of `name`, `lockUntil`, `lockedAt`, `lockedBy`.                                 |
| `lockedByValue`       | hostname           | Owner value written to `lockedBy`.                                                                |
| `retry`               | see below          | Retry policy for SQLSTATE `40001`.                                                                |
| `statementTimeoutMs`  | unset              | PostgreSQL `statement_timeout` applied to the provider-created pool.                              |
| `rejectIfExpiredOnArrival` | `true`        | Return `undefined` and leave the row when a successful write's `lockUntil` is at or before `ClockProvider.now()`. |

`DsqlRetryOptions`:

| Option         | Default | Description                                      |
| -------------- | ------- | ------------------------------------------------ |
| `maxAttempts`  | `5`     | Total attempts, including the first. Must be >= 1. |
| `baseDelayMs`  | `50`    | Base delay for capped exponential full jitter.   |
| `maxDelayMs`   | `1000`  | Maximum delay per retry.                         |
| `maxElapsedMs` | `5000`  | Elapsed-time budget. No retry starts after it.   |

Validation throws `LockException` for missing `role`, missing `hostname`/`region` when no `pool` is supplied, the `admin` role, invalid identifiers (via `SqlConfiguration`), and invalid retry or timeout values.

The provider exposes `close(): Promise<void>`. It ends only a pool that the provider created; a caller-supplied pool remains owned by the caller.

### Authentication and pool

- The default pool uses `hostname`, `port`, database `postgres`, user `role`, SSL required, and a password function backed by `@aws-sdk/dsql-signer`.
- The runtime token is `getDbConnectAuthToken()`. The admin token method is never used by the provider.
- Tokens are cached per provider/endpoint and reused until near expiry. The default lifetime is 15 minutes with a 60-second refresh margin. A later connection after expiry mints a new token.
- The pool reconnects after DSQL closes a connection. A token is checked at connect time; the session survives token expiry.
- `statementTimeoutMs`, when set, is passed to the provider-created pool as `statement_timeout`.

### Lock behavior

- Statements are the Postgres `INSERT ... ON CONFLICT DO NOTHING`, update, extend, and unlock statements from `@tslock/sql-support`.
- `insertRecord`: `ON CONFLICT` with zero rows or duplicate key is not acquired (`false`). Any other error is handled by the retry rules below.
- `updateRecord`: affected rows > 0 is acquired. Zero rows is not acquired.
- `extend(config, previousLockAtMostUntil)`: missing previous deadline returns `false` without a query. Otherwise affected rows > 0 succeeds.
- `unlock`: updates `lockUntil` to `unlockTime`, preserving `lockAtLeastFor`.
- `lock()` stays skip-if-held and uses the storage-based insert-or-update algorithm with a `LockRecordRegistry` optimization.
- On an exception during the update path, the registry cache is cleared before the error propagates.
- `rejectIfExpiredOnArrival` applies to successful acquire and extend writes. When the check fails, the provider returns `undefined` and does not delete or unlock the row.

### SQLSTATE `40001` retry

- Only SQLSTATE `40001` is retryable. Duplicate key is not acquired. Connection loss and all other errors are thrown.
- Each attempt rebuilds its statement parameters from `ClockProvider.now()`, so `lockUntil` and `unlockTime` are recomputed.
- Delay is capped exponential full jitter: `random * min(maxDelayMs, baseDelayMs * 2^(attempt - 1))`.
- A retry does not start after `maxAttempts` or `maxElapsedMs`. If every attempt ends in `40001`, the last error is thrown. Exhaustion is never mapped to `undefined`.
- A committed attempt that matches zero rows is `undefined`/`false` as appropriate.
- A connection drop during commit is a thrown storage error.

### Tests and docs

- Unit tests for options/validation, admin refusal, token reuse and refresh, connection translation, retry delays and exhaustion, recomputed deadlines, non-retryable errors, dead-on-arrival behavior, and a scripted fake for `40001`, dropped responses, and at-most-one-winner concurrent acquire.
- Contract tests against local PostgreSQL 16 with DSQL-compatible table constraints and a custom pool, plus optional environment-gated real-cluster coverage.
- README documents one-DDL-per-transaction setup, dedicated role creation, `AWS IAM GRANT`, table-only `SELECT`/`INSERT`/`UPDATE`, runtime `dsql:DbConnect` on every peer cluster ARN, setup-only `dsql:DbConnectAdmin`, token behavior, multi-region commit latency, and that multi-region DSQL remains inside the correctness claim.

## Part 2: `@tslock/dynamodb` hardening

### Backward-compatible default behavior

Existing calls keep the same table options, condition expressions, acquire/extend results, unlock swallowing, and thrown storage errors. `UpdateItem` remains the write call. Existing items without new attributes still acquire, extend, and unlock.

New document-only requirements:

- Default least privilege is `dynamodb:UpdateItem` on the lock table. `dynamodb:GetItem` is required only when `resolveAmbiguousAcquire` is enabled.
- Partition and sort keys are strings; a configured sort-key value is one shared discriminator.
- TTL is not how locks expire. TTL deletion is eventual and must stay disabled if `fence` or `version` is ever used for exclusion.
- DynamoDB global tables are outside the correctness claim: MREC last-writer-wins can admit two writes, and MRSC still excludes transaction APIs. No runtime probe.

### Additive metadata

Every successful acquire, extend, and unlock from this build stores a fresh 64-bit `writer` nonce as a hex string, even when `resolveAmbiguousAcquire` is off.

- Acquire: `SET` the existing fields plus `writer`, `ADD 1` to `version` and `fence`.
- Extend: `SET lockUntil` and `writer`, `ADD 1` to `version`.
- Unlock: `SET lockUntil` and `writer`, `ADD 1` to `version`.
- Use `ADD` with `:one = { N: '1' }`; never absolute `SET` of client-chosen numbers.
- The condition stays on `lockUntil` and `lockedBy` and ignores `version`, `fence`, and `writer`.
- `fence` and `version` are not exposed on `SimpleLock` or the provider type.

### Options

Add to `DynamoDBLockProviderOptions`:

| Option                        | Default             | Behavior                                                                                       |
| ----------------------------- | ------------------- | ---------------------------------------------------------------------------------------------- |
| `lockedBy`                    | `Utils.getHostname()` | Owner value written to `lockedBy` and used by extend/unlock conditions.                     |
| `resolveAmbiguousAcquire`     | `false`             | Resolve timeout, condition failure, HTTP 5xx, and post-dispatch transport failures with a consistent `GetItem` nonce read-back. |
| `rejectIfExpiredOnArrival`    | `false`             | Successful acquire/extend (including nonce read-back) whose deadline is at or before `ClockProvider.now()` returns `undefined` and leaves the row. |
| `requestTimeoutMs`            | unset               | Passed as `requestTimeout` to a provider-created client. Ignored for a caller-supplied client. |

Validation rejects an invalid non-positive `requestTimeoutMs` and keeps `tableName` required.

### Ambiguous acquire read-back

When `resolveAmbiguousAcquire` is enabled:

- On `ConditionalCheckFailedException`, read the item with `GetItemCommand` and `ConsistentRead: true`.
- On timeout (`TimeoutError`), HTTP 5xx, and transport failures after dispatch, read the same way. If the read-back matches this attempt's nonce, succeed; otherwise rethrow the original error.
- Throttling (`ProvisionedThroughputExceededException`, `RequestLimitExceeded`, and equivalent throttling names), authorization, validation, and known pre-dispatch failures stay thrown with no read-back.
- Extend follows the same rules and returns the extended lock on a matching nonce. Unlock resolves when a matching nonce shows the release landed; otherwise an ambiguous error is rethrown. A condition failure on unlock remains swallowed as today.
- The nonce is minted once per operation so SDK retries carry the same value.
- The read-back returns a lock only when the item's `writer` equals this attempt's nonce. When `rejectIfExpiredOnArrival` is also on, a nonce match whose stored `lockUntil` is at or before `ClockProvider.now()` returns `undefined` and leaves the row.
- With `rejectIfExpiredOnArrival` off, a nonce match still returns the lock after the deadline, matching today's wall-clock contract.
- The flag is documented as safe only when every writer on the table replaces `writer` on every successful write or the table is used only by new builds. A legacy writer can leave the old nonce and make delayed read-back return a second lock.

### Tests

Provider-local fakes under `DynamoDBClient.send` cover:

- default lost response and late-landing writes without shortening or deleting a later holder's row;
- cancellation after the fake accepted a write: row remains and the call does not report success;
- throttling throws with no read-back;
- HTTP 500/default throw and opt-in read-back; authorization and validation stay thrown with no read-back;
- nonce read-back on condition failure, same-host second caller while the lease is live, new-writer replacement, legacy-writer nonce retention, expired nonce with dead-on-arrival on and off;
- concurrent acquire with dropped responses: at most one on the default path; exactly one only with a live nonce-confirmed lease.

The existing integration suite runs unchanged against DynamoDB Local.

## Documentation and compatibility

- Update `packages/dynamodb/README.md`, add `packages/dsql/README.md`, update root package tables and relevant docs that still say the design note is not adopted.
- Add a changeset for `@tslock/dsql` and `@tslock/dynamodb`.
- No breaking change to existing DynamoDB options or default behavior.
