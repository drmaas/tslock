# @tslock/zookeeper

> TSLock provider backed by Apache [ZooKeeper](https://zookeeper.apache.org/).

A [TSLock](../../README.md) provider that uses PERSISTENT znodes (not ephemeral — locks are time-based, not session-based). Each lock is a znode whose data is the ISO-8601 string of `lockAtMostUntil`. Acquisition uses optimistic concurrency: `setData` with the znode's current `version` (CAS) on an existing znode, or `create` on a missing znode. A `BadVersionException` or `NodeExistsException` means another instance won concurrently.

This is a faithful port of ShedLock's `ZooKeeperLockProvider`.

## Installation

```bash
pnpm add @tslock/core @tslock/zookeeper zookeeper
```

## Usage

```typescript
import { createLockConfig, DefaultLockingTaskExecutor } from '@tslock/core';
import { createZooKeeperLockProvider } from '@tslock/zookeeper';
import ZooKeeper from 'zookeeper';

const client = new ZooKeeper({
  connect: 'localhost:2181',
  timeout: 15_000,
});
await new Promise<void>((resolve, reject) => {
  client.connect({}, (error) => {
    if (error) reject(error);
    else resolve();
  });
});

type ZooKeeperClient = Parameters<typeof createZooKeeperLockProvider>[0];
const provider = createZooKeeperLockProvider(client as unknown as ZooKeeperClient);
const executor = new DefaultLockingTaskExecutor(provider);

await executor.executeWithLock(() => myScheduledTask(), createLockConfig('my-task', '5m', '1m'));
```

## Configuration

`createZooKeeperLockProvider(client, options?)` accepts:

| Option     | Default       | Description                                                                                                |
| ---------- | ------------- | ---------------------------------------------------------------------------------------------------------- |
| `basePath` | `'/shedlock'` | The parent znode under which one znode per lock name is created. Created on first use if it doesn't exist. |

The znode for a lock is `${basePath}/${lockName}`.

> **Lock-name safety:** Lock names must be non-empty, contain no control characters, and be at most 1024 UTF-8 bytes. This shared limit also protects the znode path from pathological input.

## Integration tests

The shared lock and fuzz contracts run against an ephemeral ZooKeeper container:

```bash
pnpm --filter @tslock/zookeeper test:integration
```

Docker is required for this suite.

## Requirements

- Node.js >= 22
- Peer: `zookeeper` (node-zookeeper / `zk`)

## License

Apache 2.0 — see [LICENSE](../../LICENSE) for details.
