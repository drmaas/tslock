# Review: Aurora DSQL provider and DynamoDB hardening

Reviewed against [docs/specs/32-dsql-dynamodb-hardening.md](../specs/32-dsql-dynamodb-hardening.md), [docs/plans/32-dsql-dynamodb-hardening.md](../plans/32-dsql-dynamodb-hardening.md), and the adopted decisions in [docs/design/dsql-and-dynamodb-hardening.md](../design/dsql-and-dynamodb-hardening.md).

## Outcome

Pass, with environmental skips recorded below.

## Findings

### No blocking defects

- `@tslock/dsql` uses the adopted package shape and public API. It refuses the `admin` role, reuses the Postgres statements and parameter translator from `@tslock/sql-support`, caches IAM tokens until near expiry, constructs a secured `pg` pool, retries only SQLSTATE `40001` with capped exponential full jitter and attempt/elapsed caps, recomputes deadlines per attempt, throws on retry exhaustion, and leaves caller-supplied pools open.
- Dead-on-arrival rejection defaults on for DSQL and off for DynamoDB. The DSQL provider checks acquire and extend results; DynamoDB checks successful writes and nonce read-backs using the stored deadline.
- DynamoDB conditions remain unchanged and ignore the additive `writer`, `version`, and `fence` attributes. Every successful write replaces `writer`; `version` increments on every write and `fence` only on acquire. Existing items without the attributes remain compatible.
- DynamoDB ambiguous read-back covers condition failure, timeouts, HTTP 5xx, and post-dispatch transport failures. Throttling, authorization, validation, cancellation, and known pre-dispatch errors stay thrown with no read-back. A non-matching nonce rethrows the original ambiguous error.
- Documentation covers IAM least privilege, DSQL role setup and `AWS IAM GRANT`, table-only grants, peer cluster ARNs, multi-region DSQL, DynamoDB TTL and global-table limits, and mixed-fleet nonce risk.
- No core public API, shared contract, or `@tslock/test-support` behavior changed.

### Medium findings addressed in this round

- The concurrent DynamoDB nonce test now uses distinct deadlines and verifies the returned lock's unlock command matches the stored live deadline and owner. This closes the earlier gap where the test only checked that a row existed.
- Duplicate DSQL identifier validation and retry defaults were removed; the package now imports `validateIdentifier` from `@tslock/core` and shares one retry-default constant.
- Knip flagged the internal `DsqlAuthTokenSigner` type as an unused export. It is now module-private.

### Non-blocking observations

- `DsqlLockProvider` implements the storage-based lock lifecycle directly instead of extending `StorageBasedLockProvider`, because dead-on-arrival rejection applies after successful writes. Its public behavior matches the shared contract.
- The DSQL integration tests cast `DsqlLockProvider` to the shared helper's `StorageBasedLockProvider` parameter type. The helper uses only the lock contract at runtime; the cast is type-only.
- DynamoDB's test fake parser is duplicated between the same-host and fault suites. This is test-only duplication and does not affect behavior.

## Verification

Passed locally:

```bash
pnpm check:fix
pnpm -r build
pnpm typecheck
pnpm check
pnpm -r test
pnpm check:exports
pnpm check:packed-peers
```

Focused tests passed: 38 DSQL tests and 38 DynamoDB tests.

Not executed in this environment:

- `packages/dsql` local PostgreSQL 16 contract suite and `packages/dynamodb` DynamoDB Local suite: no working Docker/container runtime was available.
- Gated real Aurora DSQL cluster suite: skipped without `TSLOCK_DSQL_INTEGRATION=1` and cluster environment variables.

These integration suites must run in the Docker-backed CI integration job or an environment with a cluster before relying on the provider-created `pg` token path and real DSQL serialization behavior.
