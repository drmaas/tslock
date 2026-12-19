import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { versionSatisfiesRange } from './check-peer-dev-ranges.mjs';
import {
  assertResolvedHonoMatchesPin,
  parsePnpmListHonoVersion,
  readHonoPeerRange,
  runMinimumHonoPeerInstall,
} from './ci-install-minimum-hono-peer.mjs';

describe('ci-install-minimum-hono-peer', () => {
  it('reads the hono peer range from packages/hono/package.json', () => {
    assert.equal(readHonoPeerRange(), '^4.13.7 || ^5.0.0');
  });

  it('parses pnpm list JSON and rejects invalid shapes', () => {
    const stdout = JSON.stringify([
      {
        name: '@tslock/hono',
        devDependencies: { hono: { version: '4.13.7' } },
      },
    ]);
    assert.equal(parsePnpmListHonoVersion(stdout), '4.13.7');
    assert.throws(() => parsePnpmListHonoVersion('not json'), /not valid JSON/);
    assert.throws(() => parsePnpmListHonoVersion('{}'), /expected an array/);
    assert.throws(() => parsePnpmListHonoVersion('[]'), /did not return @tslock\/hono/);
    assert.throws(
      () =>
        parsePnpmListHonoVersion(
          JSON.stringify([{ name: '@tslock/hono', devDependencies: { hono: {} } }]),
        ),
      /missing devDependencies\.hono\.version/,
    );
  });

  it('assertResolvedHonoMatchesPin uses versionSatisfiesRange, not only string equality', () => {
    assert.doesNotThrow(() => assertResolvedHonoMatchesPin('v4.13.7', '^4.13.7 || ^5.0.0', '4.13.7'));
    assert.throws(
      () => assertResolvedHonoMatchesPin('4.14.0', '^4.13.7 || ^5.0.0', '4.13.7'),
      /expected hono@4\.13\.7/,
    );
    assert.throws(
      () => assertResolvedHonoMatchesPin('4.13.6', '^4.13.7 || ^5.0.0', '4.13.7'),
      /does not satisfy peerDependencies/,
    );
    assert.equal(versionSatisfiesRange('v4.13.7', '^4.13.7'), true);
  });

  it('validates resolved hono with versionSatisfiesRange during install (exec stubbed)', () => {
    const workspace = 'packages:\n  - packages/*\noverrides:\n  typescript: 7.0.2\n';
    const writes = [];
    const execCalls = [];
    let workspaceText = workspace;

    const listJson = JSON.stringify([
      {
        name: '@tslock/hono',
        devDependencies: { hono: { version: 'v4.13.7' } },
      },
    ]);

    assert.doesNotThrow(() =>
      runMinimumHonoPeerInstall({
        workspacePath: '/tmp/pnpm-workspace.yaml',
        peerRangeOverride: '^4.13.7 || ^5.0.0',
        honoPinOverride: '4.13.7',
        skipInstall: true,
        read: (path) => {
          if (path === '/tmp/pnpm-workspace.yaml') return workspaceText;
          throw new Error(`unexpected read ${path}`);
        },
        write: (path, content) => {
          writes.push({ path, content });
          workspaceText = content;
        },
        exec: (command) => {
          execCalls.push(command);
          if (command.startsWith('pnpm list')) return listJson;
          throw new Error(`unexpected exec ${command}`);
        },
      }),
    );

    assert.equal(execCalls.length, 1);
    assert.match(execCalls[0], /^pnpm list --filter @tslock\/hono/);
    assert.equal(writes.length, 1);
    assert.match(writes[0].content, /hono: 4\.13\.7/);
  });
});