import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { minimumVersionForPeerRange, versionSatisfiesRange } from './check-peer-dev-ranges.mjs';
import {
  assertResolvedHonoMatchesPin,
  computeHonoPin,
  parsePnpmListHonoVersion,
  readHonoPeerRange,
  runMinimumHonoPeerInstall,
} from './ci-install-minimum-hono-peer.mjs';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const honoManifestPath = join(root, 'packages/hono/package.json');

describe('ci-install-minimum-hono-peer', () => {
  it('reads the hono peer range from packages/hono/package.json', () => {
    const manifest = JSON.parse(readFileSync(honoManifestPath, 'utf8'));
    const peerRange = readHonoPeerRange();
    assert.equal(peerRange, manifest.peerDependencies.hono);
    const pin = computeHonoPin(peerRange);
    assert.equal(pin, minimumVersionForPeerRange(peerRange));
    assert.equal(versionSatisfiesRange(pin, peerRange), true);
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
      () => parsePnpmListHonoVersion(JSON.stringify([{ name: '@tslock/hono', devDependencies: { hono: {} } }])),
      /missing devDependencies\.hono\.version/,
    );
  });

  it('assertResolvedHonoMatchesPin uses versionSatisfiesRange, not only string equality', () => {
    const peerRange = readHonoPeerRange();
    assert.doesNotThrow(() => assertResolvedHonoMatchesPin('v4.13.7', peerRange, '4.13.7'));
    assert.throws(() => assertResolvedHonoMatchesPin('4.14.0', peerRange, '4.13.7'), /expected hono@4\.13\.7/);
    assert.throws(
      () => assertResolvedHonoMatchesPin('4.13.6', peerRange, '4.13.7'),
      /does not satisfy peerDependencies/,
    );
    assert.equal(versionSatisfiesRange('v4.13.7', '^4.13.7'), true);
  });

  it('derives hono pin from the committed manifest without overrides (exec stubbed)', () => {
    const peerRange = readHonoPeerRange();
    const expectedPin = computeHonoPin(peerRange);
    const workspace = 'packages:\n  - packages/*\noverrides:\n  typescript: 7.0.2\n';
    let workspaceText = workspace;

    const listJson = JSON.stringify([
      {
        name: '@tslock/hono',
        devDependencies: { hono: { version: expectedPin } },
      },
    ]);

    const result = runMinimumHonoPeerInstall({
      workspacePath: '/tmp/pnpm-workspace.yaml',
      skipInstall: true,
      read: (path) => {
        if (path === '/tmp/pnpm-workspace.yaml') return workspaceText;
        return readFileSync(path, 'utf8');
      },
      write: (_path, content) => {
        workspaceText = content;
      },
      exec: (command) => {
        if (command.startsWith('pnpm list')) return listJson;
        throw new Error(`unexpected exec ${command}`);
      },
    });

    assert.equal(result.peerRange, peerRange);
    assert.equal(result.honoPin, expectedPin);
    assert.match(workspaceText, new RegExp(`hono: ${expectedPin.replaceAll('.', '\\.')}`));
  });

  it('computes hono pin from manifest peer range without overrides (^5.0.0 stub)', () => {
    const workspace = 'packages:\n  - packages/*\noverrides:\n  typescript: 7.0.2\n';
    const manifestOnlyV5 = JSON.stringify({
      name: '@tslock/hono',
      peerDependencies: { hono: '^5.0.0' },
    });
    const expectedPin = minimumVersionForPeerRange('^5.0.0');
    assert.equal(expectedPin, '5.0.0');

    const writes = [];
    const execCalls = [];
    let workspaceText = workspace;

    const listJson = JSON.stringify([
      {
        name: '@tslock/hono',
        devDependencies: { hono: { version: expectedPin } },
      },
    ]);

    assert.doesNotThrow(() =>
      runMinimumHonoPeerInstall({
        workspacePath: '/tmp/pnpm-workspace.yaml',
        skipInstall: true,
        read: (path) => {
          if (path === '/tmp/pnpm-workspace.yaml') return workspaceText;
          if (path === honoManifestPath) return manifestOnlyV5;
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
    assert.match(writes[0].content, /hono: 5\.0\.0/);
    assert.doesNotMatch(writes[0].content, /hono: 4\.13\.7/);
  });

  it('validates resolved hono with versionSatisfiesRange during install (exec stubbed)', () => {
    const workspace = 'packages:\n  - packages/*\noverrides:\n  typescript: 7.0.2\n';
    const writes = [];
    const execCalls = [];
    let workspaceText = workspace;
    const peerRange = '^4.13.7 || ^5.0.0';
    const honoPin = minimumVersionForPeerRange(peerRange);
    assert.equal(honoPin, '4.13.7');

    const listJson = JSON.stringify([
      {
        name: '@tslock/hono',
        devDependencies: { hono: { version: 'v4.13.7' } },
      },
    ]);

    assert.doesNotThrow(() =>
      runMinimumHonoPeerInstall({
        workspacePath: '/tmp/pnpm-workspace.yaml',
        peerRangeOverride: peerRange,
        honoPinOverride: honoPin,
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
