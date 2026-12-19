import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  injectWorkspaceOverride,
  minimumVersionForPeerRange,
  parseVersion,
  peerDevRangeProblems,
  rangesIntersect,
  versionSatisfiesRange,
  workspacePeerDevRangeProblems,
} from './check-peer-dev-ranges.mjs';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');

function lowestAlternativeMinimum(peerRange) {
  const alternatives = peerRange
    .split('||')
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  let lowest = null;
  for (const alternative of alternatives) {
    const candidate = minimumVersionForPeerRange(alternative);
    if (!candidate) continue;
    if (!lowest) {
      lowest = candidate;
      continue;
    }
    const left = parseVersion(candidate);
    const right = parseVersion(lowest);
    if (!left || !right) continue;
    if (left[0] !== right[0]) {
      if (left[0] < right[0]) lowest = candidate;
      continue;
    }
    if (left[1] !== right[1]) {
      if (left[1] < right[1]) lowest = candidate;
      continue;
    }
    if (left[2] < right[2]) lowest = candidate;
  }
  return lowest;
}

describe('minimumVersionForPeerRange', () => {
  const cases = [
    ['^4.13.7 || ^5.0.0', '4.13.7'],
    ['^4.0.0 || ^5.0.0 || ^6.0.0', '4.0.0'],
    ['^2.0.0 || ^3.0.0', '2.0.0'],
    ['^5.0.0', '5.0.0'],
  ];
  for (const [range, expected] of cases) {
    it(`returns ${expected} for ${range}`, () => {
      assert.equal(minimumVersionForPeerRange(range), expected);
    });
  }

  it('returns null for invalid or empty ranges', () => {
    assert.equal(minimumVersionForPeerRange(''), null);
    assert.equal(minimumVersionForPeerRange('   '), null);
    assert.equal(minimumVersionForPeerRange('not-a-range'), null);
    assert.equal(minimumVersionForPeerRange(null), null);
  });
});

describe('injectWorkspaceOverride', () => {
  const base = 'packages:\n  - packages/*\noverrides:\n  typescript: 7.0.2\n';

  it('inserts an override after overrides:', () => {
    const updated = injectWorkspaceOverride(base, 'hono', '4.13.7');
    assert.match(updated, /overrides:\n {2}hono: 4\.13\.7\n {2}typescript:/);
  });

  it('throws when overrides: is missing', () => {
    assert.throws(() => injectWorkspaceOverride('packages:\n', 'hono', '1.0.0'), /missing overrides/);
  });

  it('throws when the key already exists', () => {
    const withHono = injectWorkspaceOverride(base, 'hono', '4.13.7');
    assert.throws(() => injectWorkspaceOverride(withHono, 'hono', '4.14.0'), /hono override already present/);
  });

  it('preserves CRLF line endings', () => {
    const crlf = 'packages:\r\n  - packages/*\r\noverrides:\r\n  typescript: 7.0.2\r\n';
    const updated = injectWorkspaceOverride(crlf, 'hono', '4.13.7');
    assert.match(updated, /overrides:\r\n {2}hono: 4\.13\.7\r\n {2}typescript:/);
  });
});

describe('peer and devDependency range intersection', () => {
  it('intersects caret, tilde, comparator, and 0.x ranges when a version satisfies both', () => {
    assert.equal(rangesIntersect('^4.0.0 || ^5.0.0 || ^6.0.0', '^6.2.1'), true);
    assert.equal(rangesIntersect('^5.0.0 || ^6.0.0', '^6.0.0'), true);
    assert.equal(rangesIntersect('^2.0.0 || ^3.0.0', '^3.2.1'), true);
    assert.equal(rangesIntersect('^4.0.0 || ^5.0.0', '^4.21.0 || ^5.0.0'), true);
    assert.equal(rangesIntersect('^10.0.0 || ^11.0.0 || ^12.0.0', '^12.1.1'), true);
    assert.equal(rangesIntersect('^7.1.0', '^7.8.1'), true);
    assert.equal(rangesIntersect('^8.10.0', '^8.11.0'), true);
    assert.equal(rangesIntersect('^0.45.2', '^0.45.2'), true);
    assert.equal(rangesIntersect('^0.29.6', '^0.29.6'), true);
    assert.equal(rangesIntersect('^0.0.3', '^0.0.3'), true);
    assert.equal(rangesIntersect('~1.2.3', '^1.2.0'), true);
    assert.equal(rangesIntersect('>=1.2.3 <2.0.0', '^1.5.0'), true);
    assert.equal(rangesIntersect('*', '^6.2.1'), true);
    assert.equal(rangesIntersect('4', '^4.2.1'), true);
    assert.equal(rangesIntersect('1.2', '^1.2.9'), true);
    assert.equal(rangesIntersect('1.2.3', '^1.2.0'), true);
  });

  it('does not intersect ranges that share no version', () => {
    assert.equal(rangesIntersect('^4.0.0', '^6.2.1'), false);
    assert.equal(rangesIntersect('^5.0.0', '^6.0.0'), false);
    assert.equal(rangesIntersect('^2.0.0', '^3.2.1'), false);
    assert.equal(rangesIntersect('^0.45.2', '^0.46.0'), false);
    assert.equal(rangesIntersect('^0.0.3', '^0.0.4'), false);
    assert.equal(rangesIntersect('~1.2.3', '^1.3.0'), false);
    assert.equal(rangesIntersect('>=1.0.0 <2.0.0', '^2.0.0'), false);
    assert.equal(rangesIntersect('4', '^5.0.0'), false);
    assert.equal(rangesIntersect('1.2.3', '^1.3.0'), false);
    assert.equal(rangesIntersect('>1.0.0', '1.0.0'), false);
  });

  it('rejects a devDependency major its peer does not list', () => {
    const problems = peerDevRangeProblems({
      name: '@tslock/redis',
      peerDependencies: { redis: '^4.0.0 || ^5.0.0 || ^6.0.0' },
      devDependencies: { redis: '^7.0.0', typescript: '^7.0.2' },
    });
    assert.deepEqual(problems, [
      '@tslock/redis: devDependencies.redis (^7.0.0) does not intersect peerDependencies.redis (^4.0.0 || ^5.0.0 || ^6.0.0)',
    ]);
  });

  it('rejects a devDependency range that cannot be compared', () => {
    const problems = peerDevRangeProblems({
      name: '@tslock/koa',
      peerDependencies: { koa: 'github:koajs/koa' },
      devDependencies: { koa: '^3.2.1' },
    });
    assert.deepEqual(problems, [
      '@tslock/koa: devDependencies.koa (^3.2.1) could not be compared with peerDependencies.koa (github:koajs/koa)',
    ]);
  });

  it('ignores @tslock ranges, peers without a devDependency, and devDependencies without a peer', () => {
    assert.deepEqual(
      peerDevRangeProblems({
        name: '@tslock/redis',
        peerDependencies: {
          '@tslock/core': 'workspace:^',
          redis: '^4.0.0 || ^5.0.0 || ^6.0.0',
        },
        devDependencies: {
          '@tslock/core': 'not-a-range',
          redis: '^6.2.1',
          typescript: '^7.0.0',
        },
      }),
      [],
    );
    assert.deepEqual(
      peerDevRangeProblems({
        name: '@tslock/node-cron',
        peerDependencies: { 'node-cron': '^3.0.0 || ^4.0.0' },
        devDependencies: { vitest: '^5.0.3' },
      }),
      [],
    );
  });

  it('accepts redis, ioredis, koa, and hono devDependencies while keeping the older majors', () => {
    const cases = [
      ['packages/redis/package.json', 'redis', ['^4.0.0', '^5.0.0', '^6.0.0']],
      ['packages/redis-ioredis/package.json', 'ioredis', ['^5.0.0', '^6.0.0']],
      ['packages/koa/package.json', 'koa', ['^2.0.0', '^3.0.0']],
      ['packages/hono/package.json', 'hono', null],
    ];
    for (const [manifestPath, dependency, majors] of cases) {
      const manifest = JSON.parse(readFileSync(join(root, manifestPath), 'utf8'));
      const peerRange = manifest.peerDependencies[dependency];
      const devRange = manifest.devDependencies[dependency];
      const alternatives = peerRange.split('||').map((part) => part.trim());
      if (majors) {
        for (const major of majors) {
          assert.ok(alternatives.includes(major), `${dependency} peer ${peerRange} is missing ${major}`);
        }
      } else {
        const computed = minimumVersionForPeerRange(peerRange);
        assert.ok(computed, `${dependency} peer ${peerRange} has no computable minimum`);
        assert.equal(computed, lowestAlternativeMinimum(peerRange));
        assert.equal(versionSatisfiesRange(computed, peerRange), true);
      }
      assert.equal(rangesIntersect(peerRange, devRange), true, `${dependency} dev ${devRange} vs peer ${peerRange}`);
    }
  });

  it('accepts every committed workspace manifest', () => {
    assert.deepEqual(workspacePeerDevRangeProblems(root), []);
  });
});
