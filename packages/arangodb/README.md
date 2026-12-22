# @tslock/arangodb

> TSLock provider backed by [ArangoDB](https://www.arangodb.com/).

A [TSLock](../../README.md) provider that implements `LockProvider` directly over the `arangojs` client. Locks are stored as documents in a collection and updated with optimistic concurrency via `_rev`.

## Installation

```bash
pnpm add @tslock/core @tslock/arangodb arangojs
```

## Usage

```typescript
import { createLockConfig, DefaultLockingTaskExecutor } from '@tslock/core';
import { createArangoDbLockProvider } from '@tslock/arangodb';
import { Database } from 'arangojs';

const db = new Database({ url: 'http://localhost:8529', auth: { username: 'root', password: '' } });

const provider = createArangoDbLockProvider(db);
const executor = new DefaultLockingTaskExecutor(provider);

await executor.executeWithLock(
  () => myScheduledTask(),
  createLockConfig({ name: 'my-task', lockAtMostFor: '5m', lockAtLeastFor: '1m' }),
);
```

## Configuration

`createArangoDbLockProvider(database, options?)` accepts:

| Option       | Default      | Description                                      |
| ------------ | ------------ | ------------------------------------------------ |
| `collection` | `'shedLock'` | The ArangoDB collection used for lock documents. |

> **Lock-name safety:** Lock names must be non-empty, contain no control characters, and be at most 1024 UTF-8 bytes because the name is stored as the document key.

## Integration tests

The shared extensible-lock and fuzz contracts run against an ephemeral ArangoDB container:

```bash
pnpm --filter @tslock/arangodb test:integration
```

Docker is required for this suite.

## Requirements

- Node.js >= 22
- Peer: `arangojs` `^10.5.0`

## License

Apache 2.0 — see [LICENSE](../../LICENSE) for details.
