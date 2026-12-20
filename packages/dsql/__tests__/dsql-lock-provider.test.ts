import {
  ClockProvider,
  createLockConfig,
  type ExtensibleLockProvider,
  extensibleLockProvider,
  type SimpleLock,
} from '@tslock/core';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DsqlLockProvider } from '../src/dsql-lock-provider.js';

interface FakePool {
  query: ReturnType<typeof vi.fn>;
  end: ReturnType<typeof vi.fn>;
}

function queryText(sql: string): 'insert' | 'update' | 'extend' | 'unlock' {
  if (sql.startsWith('INSERT')) return 'insert';
  if (sql.includes('lockedAt =')) return 'update';
  if (sql.includes('lockUntil >')) return 'extend';
  return 'unlock';
}

function fakePool(
  handler: (kind: string, values: readonly unknown[]) => Promise<{ rowCount: number | null }>,
): FakePool {
  return {
    query: vi.fn((sql: string, values: readonly unknown[]) => handler(queryText(sql), values)),
    end: vi.fn().mockResolvedValue(undefined),
  };
}

function providerWith(pool: FakePool, rejectIfExpiredOnArrival = true): DsqlLockProvider {
  return new DsqlLockProvider({
    role: 'tslock_runtime',
    pool: pool as unknown as Pool,
    rejectIfExpiredOnArrival,
  });
}

describe('DsqlLockProvider', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    ClockProvider.resetClock();
  });

  it('marks itself as extensible and refuses admin', () => {
    const pool = fakePool(async () => ({ rowCount: 1 }));
    const provider: ExtensibleLockProvider = providerWith(pool);
    expect(provider[extensibleLockProvider]).toBe(true);
    expect(() => new DsqlLockProvider({ role: ' admin ', hostname: 'cluster', region: 'us-east-1' })).toThrow();
  });

  it('does not end a caller-supplied pool', async () => {
    const pool = fakePool(async () => ({ rowCount: 1 }));
    const provider = providerWith(pool);
    await provider.close();
    expect(pool.end).not.toHaveBeenCalled();
  });

  it('ends a provider-created pool on close', async () => {
    const provider = new DsqlLockProvider({
      role: 'tslock_runtime',
      hostname: 'cluster.dsql.us-east-1.on.aws',
      region: 'us-east-1',
    });
    await expect(provider.close()).resolves.toBeUndefined();
  });

  it('returns undefined and leaves the row when an insert arrives expired', async () => {
    let now = 1_000_000;
    ClockProvider.setClock(() => now);
    const pool = fakePool(async (kind) => {
      if (kind === 'insert') {
        now = 1_060_001;
        return { rowCount: 1 };
      }
      return { rowCount: 0 };
    });
    const provider = providerWith(pool, true);
    const lock = await provider.lock(createLockConfig('job', 60_000));
    expect(lock).toBeUndefined();
    expect(pool.query).toHaveBeenCalledTimes(1);
  });

  it('returns a lock for an expired write when rejectIfExpiredOnArrival is off', async () => {
    let now = 1_000_000;
    ClockProvider.setClock(() => now);
    const pool = fakePool(async (kind) => {
      if (kind === 'insert') {
        now = 1_060_001;
        return { rowCount: 1 };
      }
      return { rowCount: 0 };
    });
    const provider = providerWith(pool, false);
    const lock = await provider.lock(createLockConfig('job', 60_000));
    expect(lock).toBeDefined();
    await expect(lock?.unlock()).resolves.toBeUndefined();
  });

  it('returns undefined and leaves the row when an update arrives expired', async () => {
    let now = 1_000_000;
    ClockProvider.setClock(() => now);
    const pool = fakePool(async (kind) => {
      if (kind === 'insert') return { rowCount: 0 };
      now = 1_060_001;
      return { rowCount: 1 };
    });
    const provider = providerWith(pool, true);
    const lock = await provider.lock(createLockConfig('job', 60_000));
    expect(lock).toBeUndefined();
    expect(pool.query.mock.calls.map(([sql]) => queryText(sql))).toEqual(['insert', 'update']);
  });

  it('returns undefined when an extend arrives expired and leaves the row', async () => {
    let now = 1_000_000;
    ClockProvider.setClock(() => now);
    const pool = fakePool(async (kind) => {
      if (kind === 'insert') return { rowCount: 1 };
      if (kind === 'extend') {
        now = 1_120_001;
        return { rowCount: 1 };
      }
      return { rowCount: 0 };
    });
    const provider = providerWith(pool, true);
    const lock = await provider.lock(createLockConfig('job', 60_000));
    expect(lock).toBeDefined();
    now = 1_010_000;
    await expect(lock?.extend(60_000, 0)).resolves.toBeUndefined();
    expect(pool.query.mock.calls.map(([sql]) => queryText(sql))).toEqual(['insert', 'extend']);
  });

  it('returns a live extended lock', async () => {
    let now = 1_000_000;
    ClockProvider.setClock(() => now);
    const pool = fakePool(async (kind) => {
      if (kind === 'insert' || kind === 'extend') return { rowCount: 1 };
      return { rowCount: 0 };
    });
    const provider = providerWith(pool, true);
    const lock = await provider.lock(createLockConfig('job', 60_000));
    now = 1_010_000;
    const extended: SimpleLock | undefined = await lock?.extend(60_000, 0);
    expect(extended).toBeDefined();
  });

  it('clears the record registry cache after an update-path exception', async () => {
    ClockProvider.setClock(() => 1_000_000);
    let failUpdate = true;
    let insertCount = 0;
    const kinds: string[] = [];
    const pool = fakePool(async (kind) => {
      kinds.push(kind);
      if (kind === 'insert') {
        insertCount += 1;
        return { rowCount: insertCount === 1 ? 0 : 1 };
      }
      if (failUpdate) {
        failUpdate = false;
        throw new Error('connection lost');
      }
      return { rowCount: 1 };
    });
    const provider = providerWith(pool, true);
    await expect(provider.lock(createLockConfig('job', 60_000))).rejects.toThrow('connection lost');
    await expect(provider.lock(createLockConfig('job', 60_000))).resolves.toBeDefined();
    expect(kinds).toEqual(['insert', 'update', 'insert']);
  });

  it('falls back to update after a duplicate-key insert', async () => {
    ClockProvider.setClock(() => 1_000_000);
    const pool = fakePool(async (kind) => {
      if (kind === 'insert') throw { code: '23505' };
      return { rowCount: 1 };
    });
    const provider = providerWith(pool, true);
    await expect(provider.lock(createLockConfig('job', 60_000))).resolves.toBeDefined();
  });
});
