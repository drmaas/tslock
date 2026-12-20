# Plan: Aurora DSQL provider and DynamoDB hardening

## 1. `@tslock/dsql` package scaffold

Create:

- `packages/dsql/package.json`
- `packages/dsql/tsconfig.json`
- `packages/dsql/tsup.config.ts`
- `packages/dsql/vitest.config.ts`
- `packages/dsql/vitest.integration.config.ts`

Use the SQL provider package layout, with peers `@tslock/core`, `@tslock/sql-support`, `pg`, and `@aws-sdk/dsql-signer`. Add dev peer packages for unit, contract, and integration tests.

## 2. DSQL source

Create:

- `src/dsql-configuration.ts` — options, validation, defaults, admin-role refusal, retry resolution.
- `src/dsql-token-provider.ts` — cached `DsqlSigner` token provider, refreshed near expiry, injectable for unit tests.
- `src/dsql-connection.ts` — named-to-positional query adapter over `pg.Pool`, duplicate-key and `40001` classification.
- `src/dsql-storage-accessor.ts` — `AbstractStorageAccessor` with capped exponential full-jitter `40001` retry and recomputed parameters per attempt.
- `src/dsql-lock-provider.ts` — provider-owned pool and signer, lock wrapper, registry, dead-on-arrival check, `close()`.
- `src/index.ts` — public exports.

Reuse `SqlConfiguration`, `createSqlStatementsSource`, `DatabaseProduct.POSTGRES`, and `translateNamedParams` from `@tslock/sql-support`.

## 3. DynamoDB source

Update:

- `src/dynamodb-lock-provider-options.ts` — resolve `lockedBy`, `resolveAmbiguousAcquire`, `rejectIfExpiredOnArrival`, `requestTimeoutMs`; validate.
- `src/dynamodb-accessor.ts` — nonce generation, additive `writer`/`version`/`fence` updates, consistent read-back, error classification, dead-on-arrival checks.
- `src/dynamodb-lock-provider.ts` — build client with optional request timeout, pass resolved options to accessor.
- `src/index.ts` — keep existing public exports and option type.

## 4. Tests

DSQL unit tests:

- `__tests__/dsql-configuration.test.ts` — defaults, validations, admin refusal.
- `__tests__/dsql-token-provider.test.ts` — reuse, refresh, signer error.
- `__tests__/dsql-storage-accessor.test.ts` — `40001` retry and recomputed params, jitter delay and caps, exhaustion throws, duplicate key, zero rows, non-retryable connection loss, unlock/extend semantics.
- `__tests__/dsql-provider.test.ts` — dead-on-arrival on acquire/extend, registry cache clear on error, custom pool ownership, close behavior.
- `__tests__/dsql-fake.test.ts` — scripted fake for dropped responses, `40001`, retry exhaustion, and concurrent acquire at most one.

DSQL integration:

- `__tests__/integration/postgresql.integration.test.ts` — local PostgreSQL 16 contract with DSQL-compatible schema and custom pool; shared `storageBasedLockProviderIntegrationTests` and `fuzzTests`.
- `__tests__/integration/dsql-cluster.integration.test.ts` — opt-in via `TSLOCK_DSQL_INTEGRATION=1`, `TSLOCK_DSQL_HOSTNAME`, `TSLOCK_DSQL_REGION`, `TSLOCK_DSQL_ROLE`; skips otherwise.

DynamoDB tests:

- Update `__tests__/dynamodb-lock-provider.test.ts` and `__tests__/dynamodb-same-host.test.ts` for new update expressions, `lockedBy` override, request timeout option, and additive metadata.
- Add `__tests__/dynamodb-faults.test.ts` with a fake under `DynamoDBClient.send` for lost response, late-landing write, cancellation, throttling, HTTP 500, authorization/validation, nonce read-back (matching/replaced/legacy), expired nonce with flag on/off, and concurrent dropped-response behavior.

## 5. Documentation and release metadata

- `packages/dsql/README.md` — install, DSQL setup (DDL, role, `AWS IAM GRANT`, grants), IAM policies for single and multi-region clusters, options, token/pool behavior, dead-on-arrival default, gated test variables.
- `packages/dynamodb/README.md` — new options, IAM least privilege, string keys, TTL and global-table limits, mixed-fleet nonce warning, metadata behavior.
- Root `README.md` — add package table entry and updated docs counts/links.
- `docs/00-vision.md`, `docs/01-architecture.md`, `docs/design/dsql-and-dynamodb-hardening.md` — record adoption and package placement.
- `.changeset/dsql-dynamodb-hardening.md` — minor changeset for `@tslock/dsql` and `@tslock/dynamodb`.

## 6. Verification

Run:

```bash
pnpm install
pnpm check:fix
pnpm --filter @tslock/dsql typecheck
pnpm --filter @tslock/dynamodb typecheck
pnpm typecheck:tests
pnpm --filter @tslock/dsql test
pnpm --filter @tslock/dynamodb test
pnpm check
pnpm -r typecheck
pnpm -r test
pnpm -r build
pnpm check:exports
pnpm check:packed-peers
```

Run Docker-backed integration tests for `@tslock/dsql` and `@tslock/dynamodb` if Docker is available; skip and record any environmental prerequisite. The real DSQL cluster test stays skipped without its environment variables.

## 7. Review

Obtain an independent review of this spec, plan, implementation, tests, and docs; write `docs/reviews/32-dsql-dynamodb-hardening.md` and fix verified findings before handoff.
