import { execSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';

const HONO_PIN = '4.13.7';
const workspacePath = 'pnpm-workspace.yaml';
const overrideMarker = 'overrides:\n';

const text = readFileSync(workspacePath, 'utf8');
if (text.includes('\n  hono:')) {
  throw new Error('hono override already committed; use a job-local override only');
}
const markerAt = text.indexOf(overrideMarker);
if (markerAt === -1) {
  throw new Error(`${workspacePath} is missing an overrides: section`);
}
const updated = `${text.slice(0, markerAt + overrideMarker.length)}  hono: ${HONO_PIN}\n${text.slice(markerAt + overrideMarker.length)}`;
if (updated === text) {
  throw new Error(`failed to inject hono override into ${workspacePath}`);
}
writeFileSync(workspacePath, updated);
const written = readFileSync(workspacePath, 'utf8');
if (!written.includes(`hono: ${HONO_PIN}`)) {
  throw new Error(`${workspacePath} does not contain hono: ${HONO_PIN} after write`);
}

execSync('pnpm install --no-frozen-lockfile', { stdio: 'inherit' });

const listStdout = execSync('pnpm list --filter @tslock/hono --depth 0 --json', { encoding: 'utf8' });
const packages = JSON.parse(listStdout);
const honoPackage = packages.find((entry) => entry.name === '@tslock/hono');
if (!honoPackage) {
  throw new Error('pnpm list did not return @tslock/hono');
}
const honoVersion = honoPackage.devDependencies?.hono?.version;
if (honoVersion !== HONO_PIN) {
  throw new Error(`@tslock/hono resolved hono@${honoVersion ?? 'missing'}, expected hono@${HONO_PIN}`);
}
