import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const INTEGRATION_TESTS = new Set([
  'test/administration-dom.test.ts',
  'test/administration.test.ts',
  'test/chapter-files.test.ts',
  'test/device-backups.test.ts',
  'test/e2e-retention.test.ts',
  'test/plugin-registry.test.ts',
  'test/server.test.ts',
  'test/user-state-delta.test.ts',
  'test/user-state-retention.test.ts',
  'test/user-state-wire.test.ts',
  'test/work-cover-deletion.test.ts',
  'test/work-migration-copy.test.ts',
  'test/work-migration-recovery.test.ts',
  'test/work-migration-same-plugin.test.ts',
  'test/work-migrations.test.ts',
  'test/works.test.ts',
]);

function resolveTestConcurrency() {
  const override = process.env.TEST_CONCURRENCY;
  if (override) {
    const parsed = Number.parseInt(override, 10);
    if (Number.isInteger(parsed) && parsed > 0) {
      return parsed;
    }
  }
  const parallelism =
    typeof os.availableParallelism === 'function'
      ? os.availableParallelism()
      : os.cpus().length;
  return Math.max(1, Math.floor(parallelism / 2));
}

function discoverAllTests() {
  const testDir = path.resolve('test');
  return fs
    .readdirSync(testDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.ts'))
    .map(entry => `test/${entry.name}`)
    .sort((a, b) => a.localeCompare(b));
}

const rawArgs = process.argv.slice(2);
const reuseWebdist = rawArgs.includes('--reuse-webdist');
const positional = rawArgs.filter(arg => arg !== '--reuse-webdist');
const mode = positional[0] ?? 'all';

const allTests = discoverAllTests();
const allSet = new Set(allTests);
for (const entry of INTEGRATION_TESTS) {
  if (!allSet.has(entry)) {
    console.error(`Integration test entry missing on disk: ${entry}`);
    process.exit(1);
  }
}

let selected;
if (mode === 'unit') {
  selected = allTests.filter(file => !INTEGRATION_TESTS.has(file));
} else if (mode === 'integration') {
  selected = allTests.filter(file => INTEGRATION_TESTS.has(file));
} else if (mode === 'all') {
  selected = allTests;
} else {
  selected = positional;
}

if (selected.length === 0) {
  console.error(`No test files selected for mode "${mode}".`);
  process.exit(1);
}

const concurrency = resolveTestConcurrency();
const env = reuseWebdist
  ? { ...process.env, NOREA_REUSE_WEBDIST: '1' }
  : process.env;

const result = spawnSync(
  process.execPath,
  ['--test', `--test-concurrency=${concurrency}`, ...selected],
  { stdio: 'inherit', env },
);

if (result.error) {
  console.error(result.error);
  process.exit(1);
}

process.exit(result.status ?? 1);
