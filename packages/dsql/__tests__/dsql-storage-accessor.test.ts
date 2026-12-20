import { ClockProvider, createLockConfig } from '@tslock/core';
import { createSqlStatementsSource, DatabaseProduct, SqlConfiguration } from '@tslock/sql-support';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DsqlQueryConnection } from '../src/dsql-connection.js';
import { DsqlStorageAccessor } from '../src/dsql-storage-accessor.js';

function statementsSource() {
  return createSqlStatementsSource(new SqlConfiguration({ databaseProduct: DatabaseProduct.POSTGRES }));
}

function serializationError(): Error & { code: string } {
  return Object.assign(new Error('serialization failure'), { code: '40001' });
}

function paramTime(params: Record<string, unknown>[], index: number, key: string): number {
  const bound = params[index];
  const value = bound?.[key];
  if (!(value instanceof Date)) throw new Error(`missing Date param ${key} at ${index}`);
  return value.getTime();
}

describe('DsqlStorageAccessor', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    ClockProvider.resetClock();
  });

  it('returns false on duplicate key without retrying', async () => {
    const query = vi.fn().mockRejectedValue({ code: '23505' });
    const accessor = new DsqlStorageAccessor({ query }, statementsSource());
    await expect(accessor.insertRecord(createLockConfig('job', 1000))).resolves.toBe(false);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('returns false for zero affected rows', async () => {
    const query = vi.fn().mockResolvedValue({ affectedRows: 0 });
    const accessor = new DsqlStorageAccessor({ query }, statementsSource());
    await expect(accessor.insertRecord(createLockConfig('job', 1000))).resolves.toBe(false);
    await expect(accessor.updateRecord(createLockConfig('job', 1000))).resolves.toBe(false);
    await expect(accessor.extend(createLockConfig('job', 1000), 500)).resolves.toBe(false);
  });

  it('does not query extend without a previous deadline', async () => {
    const query = vi.fn();
    const accessor = new DsqlStorageAccessor({ query }, statementsSource());
    await expect(accessor.extend(createLockConfig('job', 1000))).resolves.toBe(false);
    expect(query).not.toHaveBeenCalled();
  });

  it('retries 40001 with capped full jitter and recomputes update deadlines', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    let now = 1_000_000;
    ClockProvider.setClock(() => now);
    const params: Record<string, unknown>[] = [];
    const query = vi.fn(async (_sql: string, bound: Record<string, unknown>) => {
      params.push(bound);
      if (params.length === 1) {
        now = 1_010_000;
        throw serializationError();
      }
      return { affectedRows: 1 };
    });
    const accessor = new DsqlStorageAccessor({ query }, statementsSource(), {
      maxAttempts: 3,
      baseDelayMs: 50,
      maxDelayMs: 60,
      maxElapsedMs: 5000,
    });
    const config = { name: 'job', lockAtMostFor: 60_000, lockAtLeastFor: 5_000, createdAt: 1_000_000 };

    const pending = accessor.updateRecordAttempt(config);
    await vi.advanceTimersByTimeAsync(24);
    expect(query).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    const result = await pending;

    expect(result.acquired).toBe(true);
    expect(result.config.createdAt).toBe(1_010_000);
    expect(query).toHaveBeenCalledTimes(2);
    expect(paramTime(params, 0, 'lockUntil')).toBe(1_060_000);
    expect(paramTime(params, 0, 'now')).toBe(1_000_000);
    expect(paramTime(params, 0, 'unlockTime')).toBe(1_005_000);
    expect(paramTime(params, 1, 'lockUntil')).toBe(1_070_000);
    expect(paramTime(params, 1, 'now')).toBe(1_010_000);
    expect(paramTime(params, 1, 'unlockTime')).toBe(1_015_000);
  });

  it('uses a capped exponential delay on later retries', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
    ClockProvider.setClock(() => 1_000_000);
    const query = vi
      .fn()
      .mockRejectedValueOnce(serializationError())
      .mockRejectedValueOnce(serializationError())
      .mockResolvedValueOnce({ affectedRows: 1 });
    const accessor = new DsqlStorageAccessor({ query }, statementsSource(), {
      maxAttempts: 3,
      baseDelayMs: 50,
      maxDelayMs: 60,
      maxElapsedMs: 5000,
    });

    const pending = accessor.updateRecord(createLockConfig('job', 1000));
    await vi.advanceTimersByTimeAsync(24);
    expect(query).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(query).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(29);
    expect(query).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toBe(true);
    expect(query).toHaveBeenCalledTimes(3);
  });

  it('throws the last 40001 when attempts are exhausted', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    vi.spyOn(Math, 'random').mockReturnValue(0);
    ClockProvider.setClock(() => 1_000_000);
    const query = vi.fn().mockRejectedValue(serializationError());
    const accessor = new DsqlStorageAccessor({ query }, statementsSource(), {
      maxAttempts: 3,
      baseDelayMs: 10,
      maxDelayMs: 10,
      maxElapsedMs: 5000,
    });

    const expectation = expect(accessor.updateRecord(createLockConfig('job', 1000))).rejects.toMatchObject({
      code: '40001',
    });
    await vi.advanceTimersByTimeAsync(100);
    await expectation;
    expect(query).toHaveBeenCalledTimes(3);
  });

  it('stops retrying when the elapsed budget is spent', async () => {
    ClockProvider.setClock(() => 1_000_000);
    const query = vi.fn().mockRejectedValue(serializationError());
    const accessor = new DsqlStorageAccessor({ query }, statementsSource(), {
      maxAttempts: 5,
      baseDelayMs: 10,
      maxDelayMs: 10,
      maxElapsedMs: 0,
    });
    await expect(accessor.updateRecord(createLockConfig('job', 1000))).rejects.toMatchObject({ code: '40001' });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('does not retry non-serialization errors', async () => {
    ClockProvider.setClock(() => 1_000_000);
    const query = vi.fn().mockRejectedValue({ code: '57P01', message: 'connection terminated' });
    const accessor = new DsqlStorageAccessor({ query }, statementsSource(), {
      maxAttempts: 5,
      baseDelayMs: 0,
      maxDelayMs: 0,
      maxElapsedMs: 5000,
    });
    await expect(accessor.updateRecord(createLockConfig('job', 1000))).rejects.toMatchObject({ code: '57P01' });
    expect(query).toHaveBeenCalledTimes(1);
  });

  it('recomputes unlockTime on retry but keeps the expected lockUntil', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    vi.spyOn(Math, 'random').mockReturnValue(0);
    let now = 1_000_000;
    ClockProvider.setClock(() => now);
    const params: Record<string, unknown>[] = [];
    const query = vi.fn(async (_sql: string, bound: Record<string, unknown>) => {
      params.push(bound);
      if (params.length === 1) {
        now = 1_006_000;
        throw serializationError();
      }
      return { affectedRows: 1 };
    });
    const accessor = new DsqlStorageAccessor({ query }, statementsSource(), {
      maxAttempts: 2,
      baseDelayMs: 0,
      maxDelayMs: 0,
      maxElapsedMs: 5000,
    });
    const config = { name: 'job', lockAtMostFor: 60_000, lockAtLeastFor: 5_000, createdAt: 1_000_000 };

    await accessor.unlock(config);
    expect(query).toHaveBeenCalledTimes(2);
    expect(paramTime(params, 0, 'lockUntil')).toBe(1_060_000);
    expect(paramTime(params, 0, 'unlockTime')).toBe(1_005_000);
    expect(paramTime(params, 1, 'lockUntil')).toBe(1_060_000);
    expect(paramTime(params, 1, 'unlockTime')).toBe(1_006_000);
  });

  it('recomputes extend deadlines and keeps the previous deadline', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    vi.spyOn(Math, 'random').mockReturnValue(0);
    let now = 1_000_000;
    ClockProvider.setClock(() => now);
    const params: Record<string, unknown>[] = [];
    const query = vi.fn(async (_sql: string, bound: Record<string, unknown>) => {
      params.push(bound);
      if (params.length === 1) {
        now = 1_010_000;
        throw serializationError();
      }
      return { affectedRows: 1 };
    });
    const accessor = new DsqlStorageAccessor({ query }, statementsSource(), {
      maxAttempts: 2,
      baseDelayMs: 0,
      maxDelayMs: 0,
      maxElapsedMs: 5000,
    });
    const newConfig = { name: 'job', lockAtMostFor: 60_000, lockAtLeastFor: 0, createdAt: 1_000_000 };

    const effective = await accessor.extendWithConfig(newConfig, 500_000);
    expect(effective?.createdAt).toBe(1_010_000);
    expect(paramTime(params, 0, 'lockUntil')).toBe(1_060_000);
    expect(paramTime(params, 1, 'lockUntil')).toBe(1_070_000);
    expect(paramTime(params, 1, 'previousLockUntil')).toBe(500_000);
  });

  it('unlocks without returning a value', async () => {
    const query: DsqlQueryConnection['query'] = vi.fn().mockResolvedValue({ affectedRows: 1 });
    const accessor = new DsqlStorageAccessor({ query }, statementsSource());
    await expect(accessor.unlock(createLockConfig('job', 1000))).resolves.toBeUndefined();
  });
});
