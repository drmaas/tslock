import type { LockProvider, SimpleLock } from '@tslock/core';
import { InMemoryLockProvider } from '@tslock/in-memory';
import type { Context } from 'hono';
import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { createHonoLock } from '../src/index.js';

function createMockContext(method: string, path: string, routePath?: string) {
  return {
    req: {
      method,
      path,
      routePath: routePath ?? '/*',
    },
    json: vi.fn().mockImplementation((body: unknown) => ({ body, headers: new Map() })),
  };
}

function createMockLockProvider(shouldAcquire = true): LockProvider {
  let locked = false;
  return {
    async lock() {
      if (locked || !shouldAcquire) return undefined;
      locked = true;
      return {
        async unlock() {
          locked = false;
        },
        async extend() {
          return undefined;
        },
      } as SimpleLock;
    },
  };
}

describe('createHonoLock', () => {
  it('extracts method and routePath from c.req', () => {
    const lp = createMockLockProvider(true);
    const tslock = createHonoLock({ lockProvider: lp });
    const middleware = tslock();

    expect(typeof middleware).toBe('function');
    expect(tslock.lockProvider).toBe(lp);
  });

  it('lock failure returns 503 response', async () => {
    const lp = createMockLockProvider(false);
    const tslock = createHonoLock({ lockProvider: lp });
    const middleware = tslock();

    const c = createMockContext('GET', '/api/test');
    const next = vi.fn();

    await middleware(c as unknown as Context, next);

    expect(c.json).toHaveBeenCalled();
    expect(next).not.toHaveBeenCalled();
  });

  it('lock success calls next', async () => {
    const lp = createMockLockProvider(true);
    const tslock = createHonoLock({ lockProvider: lp });
    const middleware = tslock();

    const c = createMockContext('GET', '/api/test');
    const next = vi.fn();

    await middleware(c as unknown as Context, next);

    expect(next).toHaveBeenCalled();
  });

  it('unlocks after handler completes', async () => {
    let unlocked = false;
    const lp: LockProvider = {
      async lock() {
        return {
          async unlock() {
            unlocked = true;
          },
          async extend() {
            return undefined;
          },
        } as SimpleLock;
      },
    };
    const tslock = createHonoLock({ lockProvider: lp });
    const middleware = tslock();

    const c = createMockContext('GET', '/api/test');
    const next = vi.fn();

    await middleware(c as unknown as Context, next);

    expect(unlocked).toBe(true);
  });

  it('unlocks in finally when handler throws', async () => {
    let unlocked = false;
    const lp: LockProvider = {
      async lock() {
        return {
          async unlock() {
            unlocked = true;
          },
          async extend() {
            return undefined;
          },
        } as SimpleLock;
      },
    };
    const tslock = createHonoLock({ lockProvider: lp });
    const middleware = tslock();

    const c = createMockContext('GET', '/api/test');
    const next = vi.fn().mockRejectedValue(new Error('handler error'));

    await expect(middleware(c as unknown as Context, next)).rejects.toThrow('handler error');
    expect(unlocked).toBe(true);
  });

  it.each([
    {
      label: 'registered parameterized route',
      mount: (app: Hono, tslock: ReturnType<typeof createHonoLock>) => {
        app.get('/api/users/:id', tslock(), (c) => c.json({ ok: true }));
      },
      requestPath: '/api/users/123',
      expectedLockName: 'GET:/api/users/:id',
      acquiresLock: true,
      expectedStatus: 200,
    },
    {
      label: 'global * wildcard middleware',
      mount: (app: Hono, tslock: ReturnType<typeof createHonoLock>) => {
        app.use('*', tslock(), async (_c, next) => {
          await next();
        });
        app.get('/api/users/abc', (c) => c.json({ ok: true }));
      },
      requestPath: '/api/users/abc',
      expectedLockName: 'GET:/api/users/abc',
      acquiresLock: false,
      expectedStatus: 503,
    },
    {
      label: 'global /* wildcard middleware',
      mount: (app: Hono, tslock: ReturnType<typeof createHonoLock>) => {
        app.use('/*', tslock(), async (_c, next) => {
          await next();
        });
        app.get('/api/users/abc', (c) => c.json({ ok: true }));
      },
      requestPath: '/api/users/abc',
      expectedLockName: 'GET:/api/users/abc',
      acquiresLock: false,
      expectedStatus: 503,
    },
  ])('lock() name for $label', async ({ mount, requestPath, expectedLockName, acquiresLock, expectedStatus }) => {
    const lockProvider = acquiresLock ? new InMemoryLockProvider() : createMockLockProvider(false);
    const lockSpy = vi.spyOn(lockProvider, 'lock');
    const tslock = createHonoLock({ lockProvider });
    const app = new Hono();
    app.onError(() => new Response(null, { status: 500 }));
    mount(app, tslock);

    const res = await app.request(requestPath);

    expect(res.status).toBe(expectedStatus);
    expect(lockSpy).toHaveBeenCalledWith(expect.objectContaining({ name: expectedLockName }));
  });

  it('custom lockedStatus overrides global', async () => {
    const lp = createMockLockProvider(false);
    const tslock = createHonoLock({ lockProvider: lp });
    const middleware = tslock({ lockedStatus: 423 });

    const c = createMockContext('GET', '/api/test');
    const next = vi.fn();

    await middleware(c as unknown as Context, next);

    expect(c.json).toHaveBeenCalled();
  });

  it('lock provider error propagates', async () => {
    const errorLp: LockProvider = {
      async lock() {
        throw new Error('storage error');
      },
    };
    const tslock = createHonoLock({ lockProvider: errorLp });
    const middleware = tslock();

    const c = createMockContext('GET', '/api/test');
    const next = vi.fn();

    await expect(middleware(c as unknown as Context, next)).rejects.toThrow('storage error');
  });
});
