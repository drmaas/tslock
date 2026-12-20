# @tslock/dsql

> TSLock provider for Amazon Aurora DSQL.

A [TSLock](../../README.md) provider that implements the ShedLock-compatible wall-clock lock contract against [Aurora DSQL](https://aws.amazon.com/rds/aurora/dsql/). It uses the PostgreSQL wire protocol and the shared Postgres statements from [`@tslock/sql-support`](../sql-support/README.md), adds IAM token authentication and `pg` connection pooling, and retries Aurora DSQL serialization failures (`SQLSTATE 40001`).

Aurora DSQL is not a `DatabaseProduct` value in `@tslock/sql`. Use this package when the backend is Aurora DSQL.

## Installation

```bash
pnpm add @tslock/core @tslock/dsql @tslock/sql-support pg @aws-sdk/dsql-signer
pnpm add -D @types/pg
```

`@tslock/core`, `@tslock/sql-support`, `pg`, and `@aws-sdk/dsql-signer` are required peers. `@types/pg` is optional.

## Setup

Create the lock table, a dedicated runtime role, and the grants once from a deploy or admin step. Connect as the built-in `admin` role with an IAM identity that has `dsql:DbConnectAdmin`. Run each DDL statement in its own transaction and commit before the next statement; Aurora DSQL does not allow DDL and DML in the same transaction.

```sql
CREATE TABLE shedlock (
  name       VARCHAR(255) PRIMARY KEY,
  lockUntil  TIMESTAMP    NOT NULL,
  lockedAt   TIMESTAMP    NOT NULL,
  lockedBy   VARCHAR(255) NOT NULL
);
```

Create the runtime role and give it only the privileges the provider needs. The default schema for the lock table is `public`. Confirm the schema name in your cluster and use that schema in the grants if you use another schema.

```sql
CREATE ROLE tslock_runtime WITH LOGIN;
GRANT USAGE ON SCHEMA public TO tslock_runtime;
GRANT SELECT, INSERT, UPDATE ON TABLE shedlock TO tslock_runtime;
AWS IAM GRANT tslock_runtime TO 'arn:aws:iam::123456789012:role/tslock-runtime';
```

`AWS IAM GRANT` maps the database role to the runtime IAM role ARN. An IAM token alone does not create that mapping. Inspect it with:

```sql
SELECT * FROM sys.iam_pg_role_mappings;
```

The runtime IAM identity needs `dsql:DbConnect` on every cluster ARN its pool may dial. For a single-region cluster, list that cluster ARN. For a multi-region cluster, list both peer cluster ARNs. The witness region has no endpoint and is not a connect target.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": "dsql:DbConnect",
      "Resource": [
        "arn:aws:dsql:us-east-1:123456789012:cluster/cluster-id",
        "arn:aws:dsql:us-west-2:123456789012:cluster/cluster-id"
      ]
    }
  ]
}
```

Limit `dsql:DbConnectAdmin` to the setup identity, not the runtime role. The provider never calls `getDbConnectAdminAuthToken()` and refuses `role: 'admin'`.

## Usage

```typescript
import { createLockConfig, DefaultLockingTaskExecutor } from '@tslock/core';
import { DsqlLockProvider } from '@tslock/dsql';

const provider = new DsqlLockProvider({
  hostname: process.env.DSQL_ENDPOINT!,
  region: process.env.AWS_REGION!,
  role: 'tslock_runtime',
});

const executor = new DefaultLockingTaskExecutor(provider);

await executor.executeWithLock(
  () => runBatchJob(),
  createLockConfig({ name: 'batch-job', lockAtMostFor: '30m', lockAtLeastFor: '1m' }),
);

await provider.close();
```

Call `close()` when the provider owns the pool, for example at process shutdown.

## Configuration

`new DsqlLockProvider(options)` accepts:

| Option                     | Default                 | Description                                                                                                                        |
| -------------------------- | ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `role`                     | — (required)            | Database role. Refused when it is `admin`, case-insensitively after trimming.                                                      |
| `hostname`                 | required without `pool` | Aurora DSQL cluster endpoint hostname. Tokens are minted for this endpoint.                                                        |
| `region`                   | required without `pool` | AWS region for the signer and peer endpoint.                                                                                       |
| `port`                     | `5432`                  | Cluster port.                                                                                                                      |
| `pool`                     | created by provider     | Advanced `pg` pool for local tests or custom connection setup. The provider does not end a caller-supplied pool.                   |
| `tableName`                | `'shedlock'`            | Lock table name, validated as an identifier.                                                                                       |
| `columnNames`              | SQL defaults            | Partial overrides of `name`, `lockUntil`, `lockedAt`, `lockedBy`.                                                                  |
| `lockedByValue`            | `os.hostname()`         | Owner value written to `lockedBy`.                                                                                                 |
| `retry`                    | see below               | Retry policy for `SQLSTATE 40001`.                                                                                                 |
| `statementTimeoutMs`       | unset                   | PostgreSQL `statement_timeout` for a provider-created pool.                                                                        |
| `rejectIfExpiredOnArrival` | `true`                  | Return `undefined` and leave the row when a successful acquire or extend write has `lockUntil` at or before `ClockProvider.now()`. |

The provider creates its own `pg` pool with SSL required, database `postgres`, the configured role, and a password function backed by `@aws-sdk/dsql-signer`.

### Retry

| Option         | Default | Description                                            |
| -------------- | ------- | ------------------------------------------------------ |
| `maxAttempts`  | `5`     | Total attempts, including the first. Must be >= 1.     |
| `baseDelayMs`  | `50`    | Base delay for capped exponential full jitter.         |
| `maxDelayMs`   | `1000`  | Maximum delay per retry.                               |
| `maxElapsedMs` | `5000`  | Elapsed-time budget. No retry starts after it expires. |

Only `SQLSTATE 40001` is retried. Each attempt rebuilds its statement parameters and deadlines from `ClockProvider.now()`. If all attempts end in `40001`, the last error is thrown. The provider never maps retry exhaustion to `undefined`. A connection drop during commit remains a thrown storage error.

## Authentication and pooling

- The runtime token comes from `DsqlSigner.getDbConnectAuthToken()`. The admin token method is never used by the provider.
- Tokens are cached per provider and endpoint, with a 15-minute lifetime and a 60-second refresh margin. The pool reuses a token until near expiry and mints a new token for a later connection after that.
- The token is checked at connect time. A session survives token expiry, and Aurora DSQL closes connections after about one hour, so the pool reconnects as needed.
- A token is regional. Each regional endpoint needs its own token and its own cluster ARN in the `dsql:DbConnect` policy.
- If you supply `pool`, you manage its credentials, reconnect behavior, and lifecycle. The constructor still refuses the `admin` role.

## Lock behavior

- `lock()` is skip-if-held. It does not queue or wait.
- Lock validity is the wall-clock deadline `createdAt + lockAtMostFor`, matching the rest of TSLock. Nodes must have synchronized clocks.
- `unlock()` sets `lockUntil` to `max(now, createdAt + lockAtLeastFor)`, so `lockAtLeastFor` is honored.
- `extend()` is supported, so the provider works with `KeepAliveLockProvider` and `LockExtender`.
- `rejectIfExpiredOnArrival` defaults to `true`. If a write is slow enough that its deadline has already passed when the response arrives, the provider returns `undefined` and leaves the row. The next caller can take that row.
- There is no `AbortSignal` on `lock()`. An in-flight write can still land after a caller stops waiting.

## Multi-region clusters

A multi-region Aurora DSQL cluster is one logical database with two regional endpoints, synchronous commit, and strong consistency. There is no replication lag on commit and no last-writer-wins merge. It stays inside the same correctness claim as a single-region cluster. Commit latency grows with the distance between regions and with the region a caller dials.

## Limitations

- This provider is the wall-clock ShedLock-compatible contract. It does not implement lease-client's clock-free takeover, lease hold window, release flag, monotonic waiter timers, fenced writes, or fencing tokens.
- `useDbTime` and `timeZone` are not exposed. Server time does not remove the wall-clock assumption.
- The provider uses only the simple lock DML (`INSERT ... ON CONFLICT DO NOTHING` and conditional `UPDATE`). Setup DDL is a separate admin step.
- The table must be created before use. The runtime role must not run DDL.

## Testing

Unit tests cover configuration, token reuse and refresh, statement translation, retry policy, dead-on-arrival behavior, and scripted fakes for `40001`, dropped responses, and concurrent acquires.

The local PostgreSQL 16 contract runs against Testcontainers and creates an isolated `shedlock` table:

```bash
pnpm --filter @tslock/dsql test:integration
```

A running Docker daemon is required for the local PostgreSQL suite.

A real Aurora DSQL cluster suite is opt-in and skipped unless all of these variables are set:

```bash
TSLOCK_DSQL_INTEGRATION=1 \
TSLOCK_DSQL_HOSTNAME=your-cluster-id.dsql.us-east-1.on.aws \
TSLOCK_DSQL_REGION=us-east-1 \
TSLOCK_DSQL_ROLE=tslock_runtime \
pnpm --filter @tslock/dsql test:integration
```

Run the setup steps above before the cluster suite. The test uses the default `shedlock` table and does not create schema objects.

## Requirements

- Node.js >= 24
- Required peers: `@tslock/core`, `@tslock/sql-support`, `pg`, `@aws-sdk/dsql-signer`
- Optional peer types: `@types/pg`

## License

Apache 2.0 — see [LICENSE](../../LICENSE) for details.
