import {
  ConditionalCheckFailedException,
  type DynamoDBClient,
  GetItemCommand,
  type UpdateItemCommand,
} from '@aws-sdk/client-dynamodb';
import { ClockProvider, createLockConfig } from '@tslock/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DynamoDBLockProvider } from '../src/dynamodb-lock-provider.js';

type AttributeValues = Record<string, { S?: string; N?: string }>;
type Item = Record<string, string | number>;
type UpdateHandler = (
  command: UpdateItemCommand,
  apply: () => Promise<Record<string, never>>,
  index: number,
) => Promise<unknown>;

function stringValue(values: AttributeValues | undefined, token: string): string | undefined {
  return values?.[token]?.S;
}

function resolveName(name: string | undefined, names: Record<string, string> | undefined): string | undefined {
  if (!name) return undefined;
  if (name.startsWith('#')) return names?.[name];
  return name;
}

function clauseHolds(
  clause: string,
  values: AttributeValues | undefined,
  item: Item | undefined,
  names: Record<string, string> | undefined,
): boolean {
  if (clause === 'attribute_not_exists(lockUntil)') return item?.lockUntil === undefined;
  const pieces = clause.match(/^(#?\w+) (<=|=|>) (:\w+)$/);
  if (!pieces) throw new Error(`unparsed condition: ${clause}`);
  const left = item?.[resolveName(pieces[1], names) ?? ''];
  const right = stringValue(values, pieces[3] ?? '');
  if (typeof left !== 'string' || right === undefined) return false;
  if (pieces[2] === '=') return left === right;
  if (pieces[2] === '<=') return left <= right;
  if (pieces[2] === '>') return left > right;
  return false;
}

function conditionHolds(
  expression: string | undefined,
  values: AttributeValues | undefined,
  item: Item | undefined,
  names: Record<string, string> | undefined,
): boolean {
  if (!expression) return true;
  return expression.split(' OR ').some((orPart) =>
    orPart
      .trim()
      .split(' AND ')
      .every((clause) => clauseHolds(clause.trim(), values, item, names)),
  );
}

function applySet(
  item: Item,
  expression: string,
  values: AttributeValues | undefined,
  names: Record<string, string> | undefined,
): void {
  for (const assignment of expression.split(', ')) {
    const pieces = assignment.split(' = ');
    if (pieces.length !== 2) throw new Error(`unparsed assignment: ${assignment}`);
    const field = resolveName(pieces[0]?.trim(), names);
    const token = pieces[1]?.trim() ?? '';
    const value = values?.[token]?.S;
    if (!field || value === undefined) throw new Error(`missing value for ${assignment}`);
    item[field] = value;
  }
}

function applyAdd(
  item: Item,
  expression: string,
  values: AttributeValues | undefined,
  names: Record<string, string> | undefined,
): void {
  for (const addition of expression.split(', ')) {
    const pieces = addition.trim().split(' ');
    if (pieces.length !== 2) throw new Error(`unparsed addition: ${addition}`);
    const field = resolveName(pieces[0], names);
    const amount = Number(values?.[pieces[1] ?? '']?.N);
    if (!field || Number.isNaN(amount)) throw new Error(`missing addition value for ${addition}`);
    const current = typeof item[field] === 'number' ? item[field] : 0;
    item[field] = current + amount;
  }
}

function applyUpdate(
  item: Item,
  update: string | undefined,
  values: AttributeValues | undefined,
  names: Record<string, string> | undefined,
): void {
  if (!update?.startsWith('SET ')) throw new Error(`unparsed update: ${update}`);
  const addIndex = update.indexOf(' ADD ');
  const setExpression = addIndex === -1 ? update.slice(4) : update.slice(4, addIndex);
  applySet(item, setExpression, values, names);
  if (addIndex !== -1) applyAdd(item, update.slice(addIndex + 5), values, names);
}

function toAttributeMap(item: Item): Record<string, { S?: string; N?: string }> {
  const attributes: Record<string, { S?: string; N?: string }> = {};
  for (const [key, value] of Object.entries(item)) {
    attributes[key] = typeof value === 'number' ? { N: String(value) } : { S: value };
  }
  return attributes;
}

function errorWith(name: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(name), { name, ...extra });
}

class FakeDynamo {
  readonly items = new Map<string, Item>();
  readonly updateCommands: UpdateItemCommand[] = [];
  readonly getItemCommands: GetItemCommand[] = [];
  onUpdate?: UpdateHandler;
  onGetItem?: (command: GetItemCommand) => void;
  private updateIndex = 0;

  readonly send = async (command: UpdateItemCommand | GetItemCommand): Promise<unknown> => {
    if (command instanceof GetItemCommand) {
      this.getItemCommands.push(command);
      this.onGetItem?.(command);
      const name = command.input.Key?._id?.S;
      const item = name ? this.items.get(name) : undefined;
      return { Item: item ? toAttributeMap(item) : undefined };
    }
    this.updateCommands.push(command);
    const apply = async (): Promise<Record<string, never>> => {
      const input = command.input;
      const name = input.Key?._id?.S;
      if (!name) throw new Error('missing _id');
      const values = input.ExpressionAttributeValues as AttributeValues | undefined;
      const names = input.ExpressionAttributeNames as Record<string, string> | undefined;
      const current = this.items.get(name);
      if (!conditionHolds(input.ConditionExpression, values, current, names)) {
        throw new ConditionalCheckFailedException({ message: 'cond fail', $metadata: {} });
      }
      const next = { ...(current ?? {}) };
      applyUpdate(next, input.UpdateExpression, values, names);
      this.items.set(name, next);
      return {};
    };
    const index = this.updateIndex++;
    return this.onUpdate ? this.onUpdate(command, apply, index) : apply();
  };

  client(): DynamoDBClient {
    return { send: this.send } as unknown as DynamoDBClient;
  }
}

function transportError(code = 'ECONNRESET'): Error {
  return Object.assign(new Error('connection reset'), { code });
}

describe('DynamoDB fault handling', () => {
  afterEach(() => {
    ClockProvider.resetClock();
    vi.restoreAllMocks();
  });

  it('default lost response throws and leaves the landed row', async () => {
    let now = 1_000_000;
    ClockProvider.setClock(() => now);
    const table = new FakeDynamo();
    table.onUpdate = async (_command, apply) => {
      await apply();
      throw transportError();
    };
    const provider = new DynamoDBLockProvider({ tableName: 'locks', client: table.client() });
    await expect(provider.lock(createLockConfig('job', 60_000))).rejects.toThrow('connection reset');
    expect(table.items.has('job')).toBe(true);
    expect(table.getItemCommands).toHaveLength(0);
    now += 1_000;
  });

  it('default condition failure after a landed retry returns undefined while the row exists', async () => {
    ClockProvider.setClock(() => 1_000_000);
    const table = new FakeDynamo();
    table.onUpdate = async (_command, apply) => {
      await apply();
      throw new ConditionalCheckFailedException({ message: 'cond fail', $metadata: {} });
    };
    const provider = new DynamoDBLockProvider({ tableName: 'locks', client: table.client() });
    await expect(provider.lock(createLockConfig('job', 60_000))).resolves.toBeUndefined();
    expect(table.items.has('job')).toBe(true);
    expect(table.getItemCommands).toHaveLength(0);
  });

  it('late-landing write does not shorten or delete the later holder', async () => {
    let now = 1_000_000;
    ClockProvider.setClock(() => now);
    const table = new FakeDynamo();
    let releaseFirst: (() => void) | undefined;
    let firstStarted: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    const released = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    table.onUpdate = async (_command, apply, index) => {
      if (index === 0) {
        firstStarted?.();
        await released;
      }
      return apply();
    };
    const provider = new DynamoDBLockProvider({ tableName: 'locks', client: table.client() });
    const first = provider.lock(createLockConfig('job', 60_000));
    await started;

    now = 1_001_000;
    const second = await provider.lock(createLockConfig('job', 120_000));
    expect(second).toBeDefined();
    const heldUntil = table.items.get('job')?.lockUntil;
    const versionAfterSecond = table.items.get('job')?.version;

    releaseFirst?.();
    expect(await first).toBeUndefined();
    expect(table.items.get('job')?.lockUntil).toBe(heldUntil);
    expect(table.items.get('job')?.version).toBe(versionAfterSecond);
  });

  it('cancellation after the fake accepted the write leaves the row and rejects', async () => {
    ClockProvider.setClock(() => 1_000_000);
    const table = new FakeDynamo();
    table.onUpdate = async (_command, apply) => {
      await apply();
      throw errorWith('AbortError');
    };
    const provider = new DynamoDBLockProvider({
      tableName: 'locks',
      client: table.client(),
      resolveAmbiguousAcquire: true,
    });
    await expect(provider.lock(createLockConfig('job', 60_000))).rejects.toThrow('AbortError');
    expect(table.items.has('job')).toBe(true);
    expect(table.getItemCommands).toHaveLength(0);
  });

  it('throttling throws with no read-back even when ambiguous resolution is on', async () => {
    ClockProvider.setClock(() => 1_000_000);
    for (const name of [
      'ProvisionedThroughputExceededException',
      'RequestLimitExceeded',
      'ThrottlingException',
      'TooManyRequestsException',
    ]) {
      const table = new FakeDynamo();
      table.onUpdate = async () => {
        throw errorWith(name);
      };
      const provider = new DynamoDBLockProvider({
        tableName: 'locks',
        client: table.client(),
        resolveAmbiguousAcquire: true,
      });
      await expect(provider.lock(createLockConfig('job', 60_000))).rejects.toThrow(name);
      expect(table.getItemCommands).toHaveLength(0);
    }
  });

  it('authorization, validation, and pre-dispatch failures throw with no read-back', async () => {
    ClockProvider.setClock(() => 1_000_000);
    const errors = [
      errorWith('AccessDeniedException', { $metadata: { httpStatusCode: 403 } }),
      errorWith('ValidationException', { $metadata: { httpStatusCode: 400 } }),
      Object.assign(new Error('dns'), { code: 'ENOTFOUND' }),
    ];
    for (const error of errors) {
      const table = new FakeDynamo();
      table.onUpdate = async () => {
        throw error;
      };
      const provider = new DynamoDBLockProvider({
        tableName: 'locks',
        client: table.client(),
        resolveAmbiguousAcquire: true,
      });
      await expect(provider.lock(createLockConfig('job', 60_000))).rejects.toThrow(error.message);
      expect(table.getItemCommands).toHaveLength(0);
    }
  });

  it('HTTP 500 throws by default and resolves through nonce read-back when enabled', async () => {
    ClockProvider.setClock(() => 1_000_000);
    const table = new FakeDynamo();
    table.onUpdate = async (_command, apply) => {
      await apply();
      throw errorWith('InternalServerError', { $metadata: { httpStatusCode: 500 } });
    };
    const defaultProvider = new DynamoDBLockProvider({ tableName: 'locks', client: table.client() });
    await expect(defaultProvider.lock(createLockConfig('job', 60_000))).rejects.toThrow('InternalServerError');
    expect(table.getItemCommands).toHaveLength(0);

    const secondTable = new FakeDynamo();
    secondTable.onUpdate = async (_command, apply) => {
      await apply();
      throw errorWith('InternalServerError', { $metadata: { httpStatusCode: 500 } });
    };
    const provider = new DynamoDBLockProvider({
      tableName: 'locks',
      client: secondTable.client(),
      resolveAmbiguousAcquire: true,
    });
    const lock = await provider.lock(createLockConfig('job', 60_000));
    expect(lock).toBeDefined();
    expect(secondTable.getItemCommands).toHaveLength(1);
    expect(secondTable.getItemCommands[0]?.input.ConsistentRead).toBe(true);
  });

  it('timeout read-back returns a lock only for the matching nonce', async () => {
    ClockProvider.setClock(() => 1_000_000);
    const table = new FakeDynamo();
    table.onUpdate = async (_command, apply) => {
      await apply();
      throw errorWith('TimeoutError');
    };
    const provider = new DynamoDBLockProvider({
      tableName: 'locks',
      client: table.client(),
      resolveAmbiguousAcquire: true,
    });
    const lock = await provider.lock(createLockConfig('job', 60_000));
    expect(lock).toBeDefined();
    expect(table.getItemCommands).toHaveLength(1);
  });

  it('ambiguous error without a nonce match rethrows the original error', async () => {
    ClockProvider.setClock(() => 1_000_000);
    const table = new FakeDynamo();
    table.onUpdate = async () => {
      throw errorWith('TimeoutError');
    };
    const provider = new DynamoDBLockProvider({
      tableName: 'locks',
      client: table.client(),
      resolveAmbiguousAcquire: true,
    });
    await expect(provider.lock(createLockConfig('job', 60_000))).rejects.toThrow('TimeoutError');
    expect(table.getItemCommands).toHaveLength(1);
  });

  it('condition failure resolves via read-back on a matching nonce', async () => {
    ClockProvider.setClock(() => 1_000_000);
    const table = new FakeDynamo();
    table.onUpdate = async (_command, apply) => {
      await apply();
      throw new ConditionalCheckFailedException({ message: 'cond fail', $metadata: {} });
    };
    const provider = new DynamoDBLockProvider({
      tableName: 'locks',
      client: table.client(),
      resolveAmbiguousAcquire: true,
    });
    const lock = await provider.lock(createLockConfig('job', 60_000));
    expect(lock).toBeDefined();
    expect(table.getItemCommands).toHaveLength(1);
  });

  it('a second same-host caller gets undefined while the lease is live', async () => {
    let now = 1_000_000;
    ClockProvider.setClock(() => now);
    const table = new FakeDynamo();
    const provider = new DynamoDBLockProvider({
      tableName: 'locks',
      client: table.client(),
      lockedBy: 'same-host',
      resolveAmbiguousAcquire: true,
      rejectIfExpiredOnArrival: true,
    });
    const first = await provider.lock(createLockConfig('job', 60_000));
    expect(first).toBeDefined();
    now += 1_000;
    const second = await provider.lock(createLockConfig('job', 60_000));
    expect(second).toBeUndefined();
    expect(table.getItemCommands).toHaveLength(1);
  });

  it('a new writer replacing the nonce prevents delayed read-back from returning a lock', async () => {
    ClockProvider.setClock(() => 1_000_000);
    const table = new FakeDynamo();
    table.onUpdate = async (_command, apply) => {
      await apply();
      throw errorWith('TimeoutError');
    };
    table.onGetItem = () => {
      const item = table.items.get('job');
      if (item) {
        item.writer = 'fedcba9876543210';
        item.lockUntil = '1970-01-01T00:05:00.000Z';
      }
    };
    const provider = new DynamoDBLockProvider({
      tableName: 'locks',
      client: table.client(),
      resolveAmbiguousAcquire: true,
    });
    await expect(provider.lock(createLockConfig('job', 60_000))).rejects.toThrow('TimeoutError');
  });

  it('a legacy writer that leaves the nonce in place can make delayed read-back return a lock', async () => {
    let now = 1_000_000;
    ClockProvider.setClock(() => now);
    const table = new FakeDynamo();
    table.onUpdate = async (_command, apply) => {
      await apply();
      throw errorWith('TimeoutError');
    };
    table.onGetItem = () => {
      const item = table.items.get('job');
      if (item) {
        item.lockUntil = '1970-01-01T00:35:00.000Z';
        item.lockedBy = 'legacy-host';
      }
    };
    const provider = new DynamoDBLockProvider({
      tableName: 'locks',
      client: table.client(),
      resolveAmbiguousAcquire: true,
      rejectIfExpiredOnArrival: true,
    });
    now += 1_000;
    const lock = await provider.lock(createLockConfig('job', 60_000));
    expect(lock).toBeDefined();
  });

  it('rejects a dead-on-arrival successful write and leaves the row', async () => {
    let now = 1_000_000;
    ClockProvider.setClock(() => now);
    const table = new FakeDynamo();
    table.onUpdate = async (_command, apply) => {
      const result = await apply();
      now += 70_000;
      return result;
    };
    const provider = new DynamoDBLockProvider({
      tableName: 'locks',
      client: table.client(),
      rejectIfExpiredOnArrival: true,
    });
    const lock = await provider.lock(createLockConfig('job', 60_000));
    expect(lock).toBeUndefined();
    expect(table.items.has('job')).toBe(true);
  });

  it('returns a dead-on-arrival successful write when the check is off', async () => {
    let now = 1_000_000;
    ClockProvider.setClock(() => now);
    const table = new FakeDynamo();
    table.onUpdate = async (_command, apply) => {
      const result = await apply();
      now += 70_000;
      return result;
    };
    const provider = new DynamoDBLockProvider({ tableName: 'locks', client: table.client() });
    const lock = await provider.lock(createLockConfig('job', 60_000));
    expect(lock).toBeDefined();
  });

  it('rejects an expired read-back match when dead-on-arrival is on and returns it when off', async () => {
    let now = 1_000_000;
    ClockProvider.setClock(() => now);
    const table = new FakeDynamo();
    table.onUpdate = async (_command, apply) => {
      await apply();
      now += 70_000;
      throw errorWith('TimeoutError');
    };
    const provider = new DynamoDBLockProvider({
      tableName: 'locks',
      client: table.client(),
      resolveAmbiguousAcquire: true,
      rejectIfExpiredOnArrival: true,
    });
    expect(await provider.lock(createLockConfig('job', 60_000))).toBeUndefined();
    expect(table.items.has('job')).toBe(true);

    now = 1_000_000;
    const secondTable = new FakeDynamo();
    secondTable.onUpdate = async (_command, apply) => {
      await apply();
      now += 70_000;
      throw errorWith('TimeoutError');
    };
    const permissive = new DynamoDBLockProvider({
      tableName: 'locks',
      client: secondTable.client(),
      resolveAmbiguousAcquire: true,
    });
    expect(await permissive.lock(createLockConfig('job', 60_000))).toBeDefined();
  });

  it('extend resolves through read-back when its write landed before an ambiguous error', async () => {
    ClockProvider.setClock(() => 1_000_000);
    const table = new FakeDynamo();
    const provider = new DynamoDBLockProvider({
      tableName: 'locks',
      client: table.client(),
      resolveAmbiguousAcquire: true,
    });
    const lock = (await provider.lock(createLockConfig('job', 60_000)))!;
    table.onUpdate = async (_command, apply) => {
      await apply();
      throw errorWith('TimeoutError');
    };
    const extended = await lock.extend(120_000, 0);
    expect(extended).toBeDefined();
    expect(table.getItemCommands).toHaveLength(1);
    expect(table.items.get('job')?.version).toBe(2);
  });

  it('unlock resolves through read-back when its write landed before an ambiguous error', async () => {
    ClockProvider.setClock(() => 1_000_000);
    const table = new FakeDynamo();
    const provider = new DynamoDBLockProvider({
      tableName: 'locks',
      client: table.client(),
      resolveAmbiguousAcquire: true,
    });
    const lock = (await provider.lock(createLockConfig('job', 60_000, 5_000)))!;
    table.onUpdate = async (_command, apply) => {
      await apply();
      throw errorWith('InternalServerError', { $metadata: { httpStatusCode: 500 } });
    };
    await expect(lock.unlock()).resolves.toBeUndefined();
    expect(table.getItemCommands).toHaveLength(1);
    expect(table.items.get('job')?.version).toBe(2);
  });

  it('concurrent acquire with dropped responses returns at most one lock on the default path', async () => {
    ClockProvider.setClock(() => 1_000_000);
    const table = new FakeDynamo();
    table.onUpdate = async (_command, apply, index) => {
      const result = await apply();
      if (index % 2 === 0) throw transportError();
      return result;
    };
    const provider = new DynamoDBLockProvider({ tableName: 'locks', client: table.client() });
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, () => provider.lock(createLockConfig('job', 30_000))),
    );
    const locks = results.filter((result) => result.status === 'fulfilled' && result.value !== undefined);
    expect(locks.length).toBeLessThanOrEqual(1);
  });

  it('concurrent acquire with dropped responses returns exactly one live nonce-confirmed lock', async () => {
    ClockProvider.setClock(() => 1_000_000);
    const table = new FakeDynamo();
    table.onUpdate = async (_command, apply, index) => {
      const result = await apply();
      if (index % 2 === 0) throw transportError();
      return result;
    };
    const provider = new DynamoDBLockProvider({
      tableName: 'locks',
      client: table.client(),
      lockedBy: 'same-host',
      resolveAmbiguousAcquire: true,
      rejectIfExpiredOnArrival: true,
    });
    const results = await Promise.all(
      Array.from({ length: 10 }, (_value, index) => provider.lock(createLockConfig('job', 30_000 + index * 1_000))),
    );
    const locks = results.filter((result) => result !== undefined);
    expect(locks).toHaveLength(1);
    const item = table.items.get('job');
    expect(typeof item?.writer).toBe('string');
    expect(String(item?.lockUntil) > '1970-01-01T00:16:40.000Z').toBe(true);
    const heldUntil = item?.lockUntil;
    await locks[0]?.unlock();
    const unlock = table.updateCommands.find((command) =>
      command.input.UpdateExpression?.startsWith('SET lockUntil = :unlockTime'),
    );
    expect(unlock?.input.ExpressionAttributeValues?.[':expectedLockUntil']?.S).toBe(heldUntil);
    expect(unlock?.input.ExpressionAttributeValues?.[':lockedBy']?.S).toBe('same-host');
  });
});
