import type { LockProvider } from '@tslock/core';
import type { LockFailureResponse, MiddlewareConfig, RouteLockConfig } from '@tslock/middleware-core';
import { createLockMiddlewareLifecycle, resolveMiddlewareConfig, snapshotRouteConfig } from '@tslock/middleware-core';
import type { Context, MiddlewareHandler } from 'hono';
import { routePath } from 'hono/route';

function getRoutePath(c: Context): string {
  let registered: string;
  try {
    registered = routePath(c);
  } catch {
    return c.req.path;
  }
  if (registered && registered !== '/*' && registered !== '*') {
    return registered;
  }
  return c.req.path;
}

export interface HonoLockFactory {
  (routeConfig?: RouteLockConfig): MiddlewareHandler;
  lockProvider: LockProvider;
  config: MiddlewareConfig;
}

export function createHonoLock(
  input: Partial<Omit<MiddlewareConfig, 'lockProvider'>> & { lockProvider: LockProvider },
): HonoLockFactory {
  const config = resolveMiddlewareConfig(input);
  const lifecycle = createLockMiddlewareLifecycle(config);

  const factory = ((routeConfig?: RouteLockConfig): MiddlewareHandler => {
    const registeredRouteConfig = snapshotRouteConfig(routeConfig);
    return async (c, next) => {
      const path = getRoutePath(c);

      const runHandler = async () => {
        await next();
      };

      const sendLockedResponse = async (result: LockFailureResponse) => {
        c.res = c.json(result.body, result.status as 200, result.headers);
      };

      await lifecycle.executeWithLock(
        { method: c.req.method, path },
        registeredRouteConfig,
        runHandler,
        sendLockedResponse,
      );
    };
  }) as HonoLockFactory;

  factory.lockProvider = config.lockProvider;
  factory.config = config;

  return factory;
}
