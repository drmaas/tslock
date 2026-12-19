import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  injectWorkspaceOverride,
  minimumVersionForPeerRange,
  parseVersion,
  requireExactPatchVersion,
  versionSatisfiesRange,
} from './check-peer-dev-ranges.mjs';

const root = join(fileURLToPath(new URL('.', import.meta.url)), '..');
const honoManifestPath = join(root, 'packages/hono/package.json');
const defaultWorkspacePath = join(root, 'pnpm-workspace.yaml');

export function readHonoPeerRange(manifestPath = honoManifestPath, read = readFileSync) {
  let packageJson;
  try {
    packageJson = JSON.parse(read(manifestPath, 'utf8'));
  } catch (error) {
    throw new Error(`failed to read ${manifestPath}: ${error instanceof Error ? error.message : String(error)}`);
  }
  const peerRange = packageJson.peerDependencies?.hono;
  if (typeof peerRange !== 'string' || peerRange.trim().length === 0) {
    throw new Error(`${manifestPath} is missing peerDependencies.hono`);
  }
  return peerRange;
}

export function computeHonoPin(peerRange) {
  const pin = minimumVersionForPeerRange(peerRange);
  if (pin === null) {
    throw new Error(`could not compute minimum hono version for peer range ${peerRange}`);
  }
  return requireExactPatchVersion(pin, 'computed hono pin');
}

export function parsePnpmListHonoVersion(listStdout) {
  let parsed;
  try {
    parsed = JSON.parse(listStdout);
  } catch (error) {
    throw new Error(`pnpm list output is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!Array.isArray(parsed)) {
    throw new Error(`pnpm list --json expected an array, got ${typeof parsed}`);
  }
  const honoPackage = parsed.find((entry) => entry?.name === '@tslock/hono');
  if (!honoPackage) {
    throw new Error('pnpm list did not return @tslock/hono');
  }
  const honoVersion = honoPackage.devDependencies?.hono?.version;
  if (honoVersion === undefined || honoVersion === null || String(honoVersion).length === 0) {
    throw new Error('@tslock/hono entry is missing devDependencies.hono.version');
  }
  return String(honoVersion);
}

export function assertResolvedHonoMatchesPin(resolvedVersion, peerRange, pin) {
  if (!parseVersion(resolvedVersion)) {
    throw new Error(`resolved hono version is not parseable: ${resolvedVersion}`);
  }
  if (!versionSatisfiesRange(resolvedVersion, peerRange)) {
    throw new Error(
      `@tslock/hono resolved hono@${resolvedVersion} does not satisfy peerDependencies.hono (${peerRange})`,
    );
  }
  const normalizedResolved = formatNormalizedVersion(resolvedVersion);
  const normalizedPin = formatNormalizedVersion(pin);
  if (normalizedResolved !== normalizedPin) {
    throw new Error(`@tslock/hono resolved hono@${resolvedVersion}, expected hono@${pin}`);
  }
}

function formatNormalizedVersion(version) {
  const parts = parseVersion(version);
  if (!parts) return String(version).trim();
  return `${parts[0]}.${parts[1]}.${parts[2]}`;
}

export function runMinimumHonoPeerInstall(options = {}) {
  const {
    workspacePath = defaultWorkspacePath,
    honoPinOverride,
    peerRangeOverride,
    read = readFileSync,
    write = writeFileSync,
    exec = execSync,
    skipInstall = false,
  } = options;

  const peerRange = peerRangeOverride ?? readHonoPeerRange(honoManifestPath, read);
  const honoPin =
    honoPinOverride !== undefined ? requireExactPatchVersion(honoPinOverride, 'hono pin') : computeHonoPin(peerRange);

  const text = read(workspacePath, 'utf8');
  if (text.includes('\n  hono:') || text.includes('\r\n  hono:')) {
    throw new Error('hono override already committed; use a job-local override only');
  }

  const updated = injectWorkspaceOverride(text, 'hono', honoPin);
  if (updated === text) {
    throw new Error(`failed to inject hono override into ${workspacePath}`);
  }
  write(workspacePath, updated);
  const written = read(workspacePath, 'utf8');
  if (!written.includes(`hono: ${honoPin}`)) {
    throw new Error(`${workspacePath} does not contain hono: ${honoPin} after write`);
  }

  if (!skipInstall) {
    exec('pnpm install --no-frozen-lockfile', { stdio: 'inherit' });
  }

  const listStdout = exec('pnpm list --filter @tslock/hono --depth 0 --json', { encoding: 'utf8' });
  const resolved = parsePnpmListHonoVersion(listStdout);
  assertResolvedHonoMatchesPin(resolved, peerRange, honoPin);
  return { peerRange, honoPin, resolved };
}

function parsePinArg(argv) {
  const flag = argv.find((arg) => arg.startsWith('--hono-pin='));
  if (!flag) return undefined;
  const pin = flag.slice('--hono-pin='.length);
  return requireExactPatchVersion(pin, '--hono-pin');
}

export function main(argv = process.argv.slice(2)) {
  const honoPinOverride = parsePinArg(argv);
  return runMinimumHonoPeerInstall({ honoPinOverride });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
