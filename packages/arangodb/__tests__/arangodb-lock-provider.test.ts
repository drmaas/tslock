import { ClockProvider, createLockConfig, Utils } from '@tslock/core';
import type { DocumentCollection, EdgeCollection } from 'arangojs/collections';
import type { Database } from 'arangojs/databases';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ArangoDbLockDocument } from '../src/arangodb-lock-document.js';
import { ArangoDbLockProvider } from '../src/arangodb-lock-provider.js';

type ArangoCollection<T extends Record<string, unknown>> = DocumentCollection<T> & EdgeCollection<T>;
type MockFn = ReturnType<typeof vi.fn>;

interface MockCol {
  name: string;
  document: MockFn;
  save: MockFn;
  update: MockFn;
}

function makeCol(overrides: Partial<MockCol> = {}): ArangoCollection<ArangoDbLockDocument> {
  return {
    name: 'shedLock',
    document: vi.fn(),
    save: vi.fn().mockResolvedValue({}),
    update: vi.fn().mockResolvedValue({}),
    ...overrides,
  } as unknown as ArangoCollection<ArangoDbLockDocument>;
}

function makeDb(): Database {
  return {} as unknown as Database;
}

function config(name = 'test', most = 60_000, least = 0) {
  ClockProvider.setClock(() => 1_000_000);
  return createLockConfig(name, most, least);
}

describe('ArangoDbLockProvider', () => {
  afterEach(() => {
    ClockProvider.resetClock();
    vi.restoreAllMocks();
  });

  it('lock() acquires when doc not found', async () => {
    vi.spyOn(Utils, 'getHostname').mockReturnValue('host-a');
    const col = makeCol({
      document: vi.fn().mockRejectedValue({ errorNum: 1202, name: 'ArangoError' }),
    });
    const provider = new ArangoDbLockProvider(col, makeDb());
    const lock = await provider.lock(config());
    expect(lock).toBeDefined();
    expect(col.save).toHaveBeenCalledWith({
      _key: 'test',
      lockUntil: '1970-01-01T00:17:40.000Z',
      lockedAt: '1970-01-01T00:16:40.000Z',
      lockedBy: 'host-a',
    });
  });

  it('lock() acquires when doc exists with past lockUntil', async () => {
    vi.spyOn(Utils, 'getHostname').mockReturnValue('host-a');
    const col = makeCol({
      document: vi.fn().mockResolvedValue({
        _key: 'test',
        _rev: 'rev-a',
        lockUntil: '1970-01-01T00:00:00.000Z',
        lockedAt: '1970-01-01T00:00:00.000Z',
        lockedBy: 'other',
      }),
    });
    const provider = new ArangoDbLockProvider(col, makeDb());
    const lock = await provider.lock(config());
    expect(lock).toBeDefined();
    expect(col.update).toHaveBeenCalledWith(
      'test',
      {
        lockUntil: '1970-01-01T00:17:40.000Z',
        lockedAt: '1970-01-01T00:16:40.000Z',
        lockedBy: 'host-a',
      },
      { ifMatch: 'rev-a' },
    );
  });

  it('lock() returns undefined when lock is held', async () => {
    const col = makeCol({
      document: vi.fn().mockResolvedValue({
        _key: 'test',
        _rev: 'rev-a',
        lockUntil: '2999-01-01T00:00:00.000Z',
        lockedAt: '2999-01-01T00:00:00.000Z',
        lockedBy: 'other',
      }),
    });
    const provider = new ArangoDbLockProvider(col, makeDb());
    const lock = await provider.lock(config());
    expect(lock).toBeUndefined();
    expect(col.save).not.toHaveBeenCalled();
    expect(col.update).not.toHaveBeenCalled();
  });

  it('lock() propagates non-1202 errors from document()', async () => {
    const col = makeCol({
      document: vi.fn().mockRejectedValue(new Error('network error')),
    });
    const provider = new ArangoDbLockProvider(col, makeDb());
    await expect(provider.lock(config())).rejects.toThrow('network error');
  });

  it('lock() returns undefined on unique key conflict during save()', async () => {
    const col = makeCol({
      document: vi.fn().mockRejectedValue({ errorNum: 1202, name: 'ArangoError' }),
      save: vi.fn().mockRejectedValue({ errorNum: 1210, name: 'ArangoError' }),
    });
    const provider = new ArangoDbLockProvider(col, makeDb());
    const lock = await provider.lock(config());
    expect(lock).toBeUndefined();
  });

  it('lock() returns undefined on write conflict during save()', async () => {
    const col = makeCol({
      document: vi.fn().mockRejectedValue({ errorNum: 1202, name: 'ArangoError' }),
      save: vi.fn().mockRejectedValue({ errorNum: 1200, name: 'ArangoError' }),
    });
    const provider = new ArangoDbLockProvider(col, makeDb());
    const lock = await provider.lock(config());
    expect(lock).toBeUndefined();
  });

  it('lock() propagates non-conflict save() errors', async () => {
    const col = makeCol({
      document: vi.fn().mockRejectedValue({ errorNum: 1202, name: 'ArangoError' }),
      save: vi.fn().mockRejectedValue(new Error('network error')),
    });
    const provider = new ArangoDbLockProvider(col, makeDb());
    await expect(provider.lock(config())).rejects.toThrow('network error');
  });

  it('lock() returns undefined on revision conflict during update()', async () => {
    const col = makeCol({
      document: vi.fn().mockResolvedValue({
        _key: 'test',
        _rev: 'rev-a',
        lockUntil: '1970-01-01T00:00:00.000Z',
        lockedAt: '1970-01-01T00:00:00.000Z',
        lockedBy: 'other',
      }),
      update: vi.fn().mockRejectedValue({ errorNum: 1200, name: 'ArangoError' }),
    });
    const provider = new ArangoDbLockProvider(col, makeDb());
    const lock = await provider.lock(config());
    expect(lock).toBeUndefined();
  });

  it('lock() returns undefined when the doc disappears before update()', async () => {
    const col = makeCol({
      document: vi.fn().mockResolvedValue({
        _key: 'test',
        _rev: 'rev-a',
        lockUntil: '1970-01-01T00:00:00.000Z',
        lockedAt: '1970-01-01T00:00:00.000Z',
        lockedBy: 'other',
      }),
      update: vi.fn().mockRejectedValue({ errorNum: 1202, name: 'ArangoError' }),
    });
    const provider = new ArangoDbLockProvider(col, makeDb());
    const lock = await provider.lock(config());
    expect(lock).toBeUndefined();
  });

  it('lock() propagates non-conflict update() errors', async () => {
    const col = makeCol({
      document: vi.fn().mockResolvedValue({
        _key: 'test',
        _rev: 'rev-a',
        lockUntil: '1970-01-01T00:00:00.000Z',
        lockedAt: '1970-01-01T00:00:00.000Z',
        lockedBy: 'other',
      }),
      update: vi.fn().mockRejectedValue(new Error('network error')),
    });
    const provider = new ArangoDbLockProvider(col, makeDb());
    await expect(provider.lock(config())).rejects.toThrow('network error');
  });

  it('extend() returns undefined when doc not found', async () => {
    const col = makeCol({
      document: vi
        .fn()
        .mockRejectedValueOnce({ errorNum: 1202, name: 'ArangoError' })
        .mockRejectedValue({ errorNum: 1202, name: 'ArangoError' }),
    });
    const provider = new ArangoDbLockProvider(col, makeDb());
    const lock = await provider.lock(config());
    expect(lock).toBeDefined();
    const extended = await lock?.extend(60_000, 0);
    expect(extended).toBeUndefined();
  });

  it('extend() returns undefined when lockedBy does not match', async () => {
    const col = makeCol({
      document: vi.fn().mockRejectedValueOnce({ errorNum: 1202, name: 'ArangoError' }).mockResolvedValue({
        _key: 'test',
        lockUntil: '2999-01-01T00:00:00.000Z',
        lockedAt: '2999-01-01T00:00:00.000Z',
        lockedBy: 'other-host',
      }),
    });
    const provider = new ArangoDbLockProvider(col, makeDb());
    const lock = await provider.lock(config());
    expect(lock).toBeDefined();
    const extended = await lock?.extend(60_000, 0);
    expect(extended).toBeUndefined();
    expect(col.update).not.toHaveBeenCalled();
  });

  it('extend() returns undefined when lock is expired', async () => {
    const col = makeCol({
      document: vi.fn().mockRejectedValueOnce({ errorNum: 1202, name: 'ArangoError' }).mockResolvedValue({
        _key: 'test',
        lockUntil: '1970-01-01T00:00:00.000Z',
        lockedAt: '1970-01-01T00:00:00.000Z',
        lockedBy: 'hostname',
      }),
    });
    const provider = new ArangoDbLockProvider(col, makeDb());
    const lock = await provider.lock(config());
    expect(lock).toBeDefined();
    const extended = await lock?.extend(60_000, 0);
    expect(extended).toBeUndefined();
    expect(col.update).not.toHaveBeenCalled();
  });

  it('extend() succeeds when conditions are met', async () => {
    vi.spyOn(Utils, 'getHostname').mockReturnValue('hostname');
    const col = makeCol({
      document: vi.fn().mockRejectedValueOnce({ errorNum: 1202, name: 'ArangoError' }).mockResolvedValue({
        _key: 'test',
        lockUntil: '1970-01-01T00:17:40.000Z',
        lockedAt: '1970-01-01T00:00:00.000Z',
        lockedBy: 'hostname',
        _rev: 'abc123',
      }),
    });
    const provider = new ArangoDbLockProvider(col, makeDb());
    const lock = await provider.lock(config());
    expect(lock).toBeDefined();
    const extended = await lock?.extend(60_000, 0);
    expect(extended).toBeDefined();
    expect(col.update).toHaveBeenCalled();
  });

  it('extend() returns undefined when the revision no longer matches', async () => {
    vi.spyOn(Utils, 'getHostname').mockReturnValue('hostname');
    const col = makeCol({
      document: vi.fn().mockRejectedValueOnce({ errorNum: 1202, name: 'ArangoError' }).mockResolvedValue({
        _key: 'test',
        lockUntil: '1970-01-01T00:17:40.000Z',
        lockedAt: '1970-01-01T00:00:00.000Z',
        lockedBy: 'hostname',
        _rev: 'abc123',
      }),
      update: vi.fn().mockRejectedValue({ errorNum: 1200, name: 'ArangoError' }),
    });
    const provider = new ArangoDbLockProvider(col, makeDb());
    const lock = await provider.lock(config());
    expect(lock).toBeDefined();
    const extended = await lock?.extend(60_000, 0);
    expect(extended).toBeUndefined();
  });

  it('extend() propagates non-conflict errors', async () => {
    vi.spyOn(Utils, 'getHostname').mockReturnValue('hostname');
    const col = makeCol({
      document: vi.fn().mockRejectedValueOnce({ errorNum: 1202, name: 'ArangoError' }).mockResolvedValue({
        _key: 'test',
        lockUntil: '1970-01-01T00:17:40.000Z',
        lockedAt: '1970-01-01T00:00:00.000Z',
        lockedBy: 'hostname',
        _rev: 'abc123',
      }),
      update: vi.fn().mockRejectedValue(new Error('network error')),
    });
    const provider = new ArangoDbLockProvider(col, makeDb());
    const lock = await provider.lock(config());
    expect(lock).toBeDefined();
    await expect(lock?.extend(60_000, 0)).rejects.toThrow('network error');
  });

  it('unlock() sets unlockTime when lockedBy matches this host', async () => {
    vi.spyOn(Utils, 'getHostname').mockReturnValue('this-host');
    const col = makeCol({
      document: vi.fn().mockRejectedValueOnce({ errorNum: 1202, name: 'ArangoError' }).mockResolvedValue({
        _key: 'test',
        lockUntil: '1970-01-01T00:17:40.000Z',
        lockedAt: '2999-01-01T00:00:00.000Z',
        lockedBy: 'this-host',
        _rev: 'rev-a',
      }),
    });
    const provider = new ArangoDbLockProvider(col, makeDb());
    const lock = (await provider.lock(config('test', 60_000, 5_000)))!;
    await lock.unlock();
    expect(col.update).toHaveBeenCalledWith('test', { lockUntil: '1970-01-01T00:16:45.000Z' }, { ifMatch: 'rev-a' });
  });

  it('unlock() does not update when a different host holds the document', async () => {
    vi.spyOn(Utils, 'getHostname').mockReturnValue('this-host');
    const col = makeCol({
      document: vi.fn().mockRejectedValueOnce({ errorNum: 1202, name: 'ArangoError' }).mockResolvedValue({
        _key: 'test',
        lockUntil: '2999-01-01T00:00:00.000Z',
        lockedAt: '2999-01-01T00:00:00.000Z',
        lockedBy: 'other-host',
        _rev: 'rev-b',
      }),
    });
    const provider = new ArangoDbLockProvider(col, makeDb());
    const lock = (await provider.lock(config()))!;
    await expect(lock.unlock()).resolves.toBeUndefined();
    expect(col.update).not.toHaveBeenCalled();
  });

  it('unlock() swallows document-not-found from the update', async () => {
    vi.spyOn(Utils, 'getHostname').mockReturnValue('this-host');
    const col = makeCol({
      document: vi.fn().mockRejectedValueOnce({ errorNum: 1202, name: 'ArangoError' }).mockResolvedValue({
        _key: 'test',
        lockUntil: '1970-01-01T00:17:40.000Z',
        lockedAt: '2999-01-01T00:00:00.000Z',
        lockedBy: 'this-host',
        _rev: 'rev-a',
      }),
      update: vi.fn().mockRejectedValue({ errorNum: 1202, name: 'ArangoError' }),
    });
    const provider = new ArangoDbLockProvider(col, makeDb());
    const lock = (await provider.lock(config()))!;
    await expect(lock.unlock()).resolves.toBeUndefined();
  });

  it('unlock() swallows document-not-found errors', async () => {
    const col = makeCol({
      document: vi.fn().mockRejectedValue({ errorNum: 1202, name: 'ArangoError' }),
      update: vi.fn().mockRejectedValue({ errorNum: 1202, name: 'ArangoError' }),
    });
    const provider = new ArangoDbLockProvider(col, makeDb());
    const lock = (await provider.lock(config()))!;
    await expect(lock.unlock()).resolves.toBeUndefined();
    expect(col.update).not.toHaveBeenCalled();
  });

  it('unlock() resolves when the stored revision no longer matches', async () => {
    vi.spyOn(Utils, 'getHostname').mockReturnValue('this-host');
    const update = vi.fn().mockRejectedValue({ errorNum: 1200, name: 'ArangoError' });
    const col = makeCol({
      document: vi.fn().mockRejectedValueOnce({ errorNum: 1202, name: 'ArangoError' }).mockResolvedValue({
        _key: 'test',
        lockUntil: '1970-01-01T00:17:40.000Z',
        lockedAt: '2999-01-01T00:00:00.000Z',
        lockedBy: 'this-host',
        _rev: 'rev-a',
      }),
      update,
    });
    const provider = new ArangoDbLockProvider(col, makeDb());
    const lock = (await provider.lock(config()))!;
    await expect(lock.unlock()).resolves.toBeUndefined();
    expect(update).toHaveBeenCalledWith('test', expect.objectContaining({ lockUntil: expect.any(String) }), {
      ifMatch: 'rev-a',
    });
  });

  it('unlock() propagates non-1202 errors', async () => {
    vi.spyOn(Utils, 'getHostname').mockReturnValue('this-host');
    const col = makeCol({
      document: vi.fn().mockRejectedValueOnce({ errorNum: 1202, name: 'ArangoError' }).mockResolvedValue({
        _key: 'test',
        lockUntil: '1970-01-01T00:17:40.000Z',
        lockedAt: '2999-01-01T00:00:00.000Z',
        lockedBy: 'this-host',
        _rev: 'rev-a',
      }),
      update: vi.fn().mockRejectedValue(new Error('network error')),
    });
    const provider = new ArangoDbLockProvider(col, makeDb());
    const lock = (await provider.lock(config()))!;
    await expect(lock.unlock()).rejects.toThrow('network error');
  });

  it('unlock after extend throws on original lock', async () => {
    vi.spyOn(Utils, 'getHostname').mockReturnValue('hostname');
    const col = makeCol({
      document: vi.fn().mockRejectedValueOnce({ errorNum: 1202, name: 'ArangoError' }).mockResolvedValue({
        _key: 'test',
        lockUntil: '1970-01-01T00:17:40.000Z',
        lockedAt: '1970-01-01T00:00:00.000Z',
        lockedBy: 'hostname',
        _rev: 'abc123',
      }),
    });
    const provider = new ArangoDbLockProvider(col, makeDb());
    const lock = (await provider.lock(config()))!;
    const extended = await lock.extend(120_000, 0);
    expect(extended).toBeDefined();
    await expect(lock.unlock()).rejects.toThrow('Lock has already been released or extended');
  });
});
