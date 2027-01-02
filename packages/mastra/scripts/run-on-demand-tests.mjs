#!/usr/bin/env node
/**
 * #392: the service-free @tourbillon/mastra on-demand tool-schema tests CI runs
 * (`pnpm --filter @tourbillon/mastra test:on-demand`, job `unit-tests` in .github/workflows/ci.yml).
 *
 * Same pattern as run-tb363-tests.mjs: the CI script is an EXACT pinned command, the suite is
 * an EXPLICIT file list, and every listed file must exist on disk or the runner fails LOUD.
 * The exact list is pinned by packages/scheduler/src/ci-coverage-s316-s4-s328-s4.test.ts.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const MASTRA_ROOT = fileURLToPath(new URL('..', import.meta.url));

export const ON_DEMAND_TEST_FILES = [
  'src/tool-search.test.ts',
  'src/chat-controller.test.ts',
  'src/observability/map-span.test.ts',
  'src/heartbeat-on-demand-wiring.test.ts',
  'src/heartbeat-controller-task-tools-400.test.ts',
];

export function listOnDemandTestFiles() {
  const missing = ON_DEMAND_TEST_FILES.filter((f) => !existsSync(join(MASTRA_ROOT, f)));
  if (missing.length > 0) {
    throw new Error(`mastra test:on-demand: ON_DEMAND_TEST_FILES entries missing on disk: ${missing.join(', ')}`);
  }
  if (ON_DEMAND_TEST_FILES.length < 5) {
    throw new Error(
      `mastra test:on-demand: expected at least 5 files, got ${ON_DEMAND_TEST_FILES.length} — list shrunken?`,
    );
  }
  return [...ON_DEMAND_TEST_FILES];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let files;
  try {
    files = listOnDemandTestFiles();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  const env = {
    ...process.env,
    DATABASE_URL: process.env.DATABASE_URL ?? 'postgres://ci:ci@127.0.0.1:1/unused',
    REDIS_URL: process.env.REDIS_URL ?? 'redis://127.0.0.1:1',
  };
  const localTsx = join(MASTRA_ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');
  const tsx = existsSync(localTsx) ? localTsx : 'tsx';
  console.log(`mastra test:on-demand: ${files.length} files (${files.join(', ')})`);
  const result = spawnSync(tsx, ['--test', ...process.argv.slice(2), ...files], {
    cwd: MASTRA_ROOT,
    stdio: 'inherit',
    env,
    shell: process.platform === 'win32',
  });
  if (result.error) {
    console.error(result.error.message);
    process.exit(1);
  }
  process.exit(result.status ?? 1);
}
