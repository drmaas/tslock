import { ClockProvider, createLockConfig } from '@tslock/core';
import type { Pool } from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DsqlLockProvider } from '../src/dsql-lock-provider.js';

type WriteKind = 'insert' | 'update' | 'extend' | 'unlock';

interface Row {
  lockUntil: Date;
  lockedAt: Date;
  lockedBy: string;
}

interface FakeOptions {
  serializationFailures?: number;
  dropWrite?: (kind: WriteKind) => boolean;
}

function writeKind(sql: string): WriteKind {
  if (sql.startsWith('INSERT')) return 'insert';
  if (sql.includes('lockedAt =')) return 'update';
  if (sql.includes('lockUntil >')) return 'extend';
  return 'unlock';
}

class FakeDsqlPool {
  readonly rows = new Map<string, Row>();
  readonly end = vi.fn().mockResolvedValue(undefined);
  private serializationFailures: number;
  private readonly dropWrite: ((kind: WriteKind) => boolean) | undefined;

  constructor(options: FakeOptions = {}) {
    this.serializationFailures = options.serializationFailures ?? 0;
    this.dropWrite = options.dropWrite;
  }

  readonly query = async (sql: string, values: readonly unknown[]): Promise<{ rowCount: number | null }> => {
    if (this.serializationFailures > 0) {
      this.serializationFailures -= 1;
      throw Object.assign(new Error('serialization failure'), { code: '40001' });
    }
    const kind = writeKind(sql);
    const result = this.apply(kind, values);
    if (result.rowCount > 0 && this.dropWrite?.(kind)) {
      throw Object.assign(new Error('connection reset'), { code: 'ECONNRESET' });
    }
    return result;
  };

  private apply(kind: WriteKind, values: readonly unknown[]): { rowCount: number } {
    if (kind === 'insert') {
      const name = values[0] as string;
      if (this.rows.has(name)) return { rowCount: 0 };
      this.rows.set(name, {
        lockUntil: values[1] as Date,
        lockedAt: values[2] as Date,
        lockedBy: values[3] as string,
      });
      return { rowCount: 1 };
    }
    if (kind === 'update') {
      const [lockUntil, now, lockedBy, name] = values as [Date, Date, string, string];
      const row = this.rows.get(name);
      if (!row || row.lockUntil.getTime() > now.getTime()) return { rowCount: 0 };
      row.lockUntil = lockUntil;
      row.lockedAt = now;
      row.lockedBy = lockedBy;
      return { rowCount: 1 };
    }
    if (kind === 'extend') {
      const [lockUntil, name, lockedBy, now, previous] = values as [Date, string, string, Date, Date];
      const row = this.rows.get(name);
      if (
        !row ||
        row.lockedBy !== lockedBy ||
        row.lockUntil.getTime() <= now.getTime() ||
        row.lockUntil.getTime() !== previous.getTime()
      ) {
        return { rowCount: 0 };
      }
      row.lockUntil = lockUntil;
      return { rowCount: 1 };
    }
    const [unlockTime, name, lockedBy, expected] = values as [Date, string, string, Date];
    const row = this.rows.get(name);
    if (!row || row.lockedBy !== lockedBy || row.lockUntil.getTime() !== expected.getTime()) {
      return { rowCount: 0 };
    }
    row.lockUntil = unlockTime;
    return { rowCount: 1 };
  }
}

function providerWith(
  pool: FakeDsqlPool,
  retry?: { maxAttempts?: number; baseDelayMs?: number; maxDelayMs?: number; maxElapsedMs?: number },
) {
  return new DsqlLockProvider({
    role: 'tslock_runtime',
    pool: pool as unknown as Pool,
    retry: retry ?? { maxAttempts: 1, baseDelayMs: 0, maxDelayMs: 0, maxElapsedMs: 1000 },
  });
}

describe('DsqlLockProvider scripted fake', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    ClockProvider.resetClock();
  });

  it('throws on a dropped response after the insert landed and leaves the row', async () => {
    ClockProvider.setClock(() => 1_000_000);
    const pool = new FakeDsqlPool({ dropWrite: (kind) => kind === 'insert' });
    const provider = providerWith(pool);

    await expect(provider.lock(createLockConfig('job', 60_000))).rejects.toMatchObject({ code: 'ECONNRESET' });
    expect(pool.rows.has('job')).toBe(true);
  });

  it('retries 40001 and acquires on a later attempt', async () => {
    ClockProvider.setClock(() => 1_000_000);
    const pool = new FakeDsqlPool({ serializationFailures: 2 });
    const querySpy = vi.spyOn(pool, 'query');
    const provider = providerWith(pool, { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2, maxElapsedMs: 1000 });

    const lock = await provider.lock(createLockConfig('job', 60_000));
    expect(lock).toBeDefined();
    expect(querySpy).toHaveBeenCalledTimes(3);
    expect(pool.rows.get('job')?.lockUntil.getTime()).toBe(1_060_000);
  });

  it('throws when the 40001 retry budget is exhausted', async () => {
    ClockProvider.setClock(() => 1_000_000);
    const pool = new FakeDsqlPool({ serializationFailures: 10 });
    const querySpy = vi.spyOn(pool, 'query');
    const provider = providerWith(pool, { maxAttempts: 3, baseDelayMs: 0, maxDelayMs: 0, maxElapsedMs: 1000 });

    await expect(provider.lock(createLockConfig('job', 60_000))).rejects.toMatchObject({ code: '40001' });
    expect(querySpy).toHaveBeenCalledTimes(3);
    expect(pool.rows.has('job')).toBe(false);
  });

  it('returns at most one lock from concurrent acquires with no lost response', async () => {
    ClockProvider.setClock(() => 1_000_000);
    const pool = new FakeDsqlPool();
    const provider = providerWith(pool);
    const config = createLockConfig('job', 30_000);

    const results = await Promise.all(Array.from({ length: 20 }, () => provider.lock(config)));
    const locks = results.filter((result) => result !== undefined);
    expect(locks.length).toBeLessThanOrEqual(1);
    expect(locks).toHaveLength(1);
    await locks[0]?.unlock();
  });

  it('returns at most one lock from concurrent acquires with a dropped response', async () => {
    ClockProvider.setClock(() => 1_000_000);
    let dropped = false;
    const pool = new FakeDsqlPool({
      dropWrite: (kind) => {
        if (!dropped && kind === 'insert') {
          dropped = true;
          return true;
        }
        return false;
      },
    });
    const provider = providerWith(pool);
    const config = createLockConfig('job', 30_000);

    const results = await Promise.allSettled(Array.from({ length: 20 }, () => provider.lock(config)));
    const locks = results.flatMap((result) =>
      result.status === 'fulfilled' && result.value !== undefined ? [result.value] : [],
    );
    expect(locks.length).toBeLessThanOrEqual(1);
    expect(pool.rows.has('job')).toBe(true);
    await locks[0]?.unlock();
  });
});
