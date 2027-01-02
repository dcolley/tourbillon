#!/usr/bin/env node
/**
 * S330-S1: the service-free web harness suite that CI runs (`pnpm --filter web test:harness`,
 * job `unit-tests` in .github/workflows/ci.yml).
 *
 * Why a runner script instead of a package.json one-liner: a script like
 * `tsx --test lib/harness/*.test.ts lib/chat-send-key.test.ts` can be mutated (drop the file
 * behind `&& echo`, inject `--test-name-pattern=…`) while every text-regex pin on
 * package.json stays GREEN — CI then reports success on a silently shrunken suite (48 of 72).
 * Same failure class as the scheduler's run-unit-tests.mjs (S328-S4), so same fix:
 *   - the CI script is an EXACT command (`node scripts/run-harness-tests.mjs`), pinned;
 *   - the suite is an EXPLICIT file list (no glob, no shell expansion), pinned by
 *     packages/scheduler/src/ci-coverage-s316-s4-s328-s4.test.ts via the exports below;
 *   - a new lib/harness/*.test.ts file that is not added to HARNESS_TEST_FILES fails LOUD
 *     here (drift check) instead of escaping the run.
 *
 * Deliberately NO --test-force-exit and NO --test-name-pattern in the spawn args: force-exit
 * can drop whole files while exiting 0 (the S322-S1 flake class) and a name pattern silently
 * shrinks the run. Extra CLI args are forwarded before the files for local filtering only —
 * ci.yml is pinned to the bare command.
 *
 * DATABASE_URL / REDIS_URL default to a closed port (as in the scheduler runner) so a harness
 * test that quietly starts needing a service fails fast and loud instead of finding a dev box's
 * database. CI's unit-tests job sets the same values at job level.
 */
import { existsSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const WEB_ROOT = fileURLToPath(new URL('..', import.meta.url));

/**
 * The whole CI harness suite, explicitly. Files live in two places on purpose:
 * lib/harness/ (callback gate + chat) and lib/chat-send-key.test.ts (S305-S1, outside the
 * harness folder). Adding a file? Also update the pinned list in
 * packages/scheduler/src/ci-coverage-s316-s4-s328-s4.test.ts.
 */
export const HARNESS_TEST_FILES = [
  'lib/auth/run-id-header-114.test.ts', // #114: run-id header never replaces the signed run
  'lib/auth/issue-interactions-115.test.ts', // #115: requestConfirmation interactions route auth + tenancy
  'lib/auth/agent-token-archived.test.ts', // #116 / #120: chat and run tokens vs archived, paused, timer-paused
  'lib/chat-send-key.test.ts',
  'lib/harness/callback-chat.test.ts',
  'lib/harness/callback-gate.test.ts',
  // #281: the external-harness connection-test engine and its board server action.
  'lib/harness/connection-action.test.ts',
  'lib/harness/connection-test.test.ts',
  'lib/vault-oauth-state-clock.test.ts',
  // TB-363 (Test verdict MUST-3): the notice tests that carry the A1/A2/A3/A5/A6/A8/A10/A12 and
  // claim-key (M6/M7) mutant kills. Kill attributions must name tests CI actually runs, so these
  // are pinned here (deepEqual-pinned in packages/scheduler/src/ci-coverage-s316-s4-s328-s4.test.ts).
  'lib/agui/client/thread-history-notices.test.ts',
  'lib/agui/client/agent-chat-client-notices.test.ts',
  'components/assistant/agent-chat-notice-render.test.ts',
  'components/chat/chat-stream-events.test.ts',
  'lib/assistant/task-progress-signals.test.ts',
  // TB-363 (Test verdict 5c93eddd, HOLD M21b): the bridge deliver-refusal units
  // (blocked/discard => false, persist => true) are the M21b killer and must be CI-run.
  'lib/assistant/task-progress-bridge.test.ts',
  // TB-363 (verdict 5c93eddd soft N-1): the persist-path agent-pool eviction killer.
  'lib/chat/registry-chat-session-id-332-s1.test.ts',
  // TB-HOTFIX-REDACT: the SSR notice render seed (M3/M5/M6/M7/M8/M9/M13/M15 kills, MUST-SSR canary).
  'components/assistant/agent-chat-notice-redact-render.test.ts',
  // TB-370-FIX1 (audit A41/MUST-4, M63-M69 killers): the #364 failure/retry suites exist on
  // the head but were NOT CI-run — an unpinned unit file is not a kill. Pinned here AND in
  // the scheduler ci-coverage deepEqual mirror.
  'lib/agui/client/send-error-364.test.ts', // M65 killer (classifySendError redacts technical)
  'lib/agui/failure-marker-364.test.ts', // M68/M69 killers + the redactor linear-time/secret cells
  'components/assistant/agent-chat-failure-ui-364.test.ts', // M63 killer (FailureBlock view pass)
  'lib/agui/client/agent-chat-client-retry-364.test.ts', // M67 killer (control() friendly banner)
  'app/api/agui/agui-route.test.ts', // #364 server route suite (marker/SSE machine fields)
  // #373: no-op history/DM polls keep referential identity; typing does not re-render the transcript.
  'lib/agui/client/chat-history-identity.test.ts',
  'components/assistant/agent-dms-poll-identity.test.ts',
  'components/assistant/agent-chat-typing-render.test.ts',
  // #373 hold: send-key / stopping pins, the live composer, the DM hook, and keystroke latency.
  'components/assistant/agent-chat-send-key.test.ts',
  'components/assistant/agent-chat-stopping-silent.test.ts',
  'components/assistant/agent-chat-composer-live.test.ts',
  'components/assistant/agent-dms-hook-identity.test.ts',
  'components/assistant/agent-chat-keystroke-latency.test.ts',
  // PTTP-4 (#369): result persisted, redacted wake payload + threadId, busy row.
  'lib/assistant/task-result-wake.test.ts',
  'lib/assistant/task-result-busy.test.ts',
  // PTTP-4 (#369): notice result DOM, and the production wake context key set.
  'components/assistant/agent-chat-notice-result-render.test.ts',
  'app/api/chat/tasks-result/route-result.test.ts',
  'lib/assistant/task-progress-bridge-tb369.test.ts',
  // TB-386 (Test PROVISIONAL HOLD, MUST-1/2/3/4/6/7): the #385 heartbeat header badge
  // suite — colours/pulse/label (was unpinned), the poller (interval, terminal stops
  // incl. timed_out, timer cleanup, fetch-error), and the page-header placement +
  // active-company scoping pins. Kills only count from CI-run tests, so they are pinned.
  'lib/heartbeat-status-badge.test.ts',
  'lib/heartbeat-run-status-live.test.ts',
  'lib/heartbeat-run-page-header.test.ts',
  // TB-386 (soft S1): Overview must not re-duplicate the run status (J01/J02 killers).
  'lib/heartbeat-overview-nondup.test.ts',
  // TB-386 (MUST-5): the #106 live-route guard cells (anon 401 / agent 403 / foreign
  // company 404 / own 200) — security kills (A01/A02) need a CI-run killer.
  'app/api/board-guarded-routes.test.ts',
  // #392: core-only heartbeat steps send fewer schemas; a non-core tool loads in-wake.
  'lib/harness/on-demand-tool-schemas-392.test.ts',
];

const HARNESS_DIR = 'lib/harness';

/** Every *.test.ts currently on disk under lib/harness/, sorted. */
export function listHarnessDirTestFiles() {
  const out = [];
  const dir = join(WEB_ROOT, HARNESS_DIR);
  if (existsSync(dir)) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      if (entry.name.endsWith('.test.ts')) out.push(`${HARNESS_DIR}/${entry.name}`);
    }
  }
  return out.sort();
}

/**
 * The files to run, after failing loud on drift: every pinned file must exist, and every
 * *.test.ts on disk under lib/harness/ must be pinned. A mutation that deletes a file from
 * HARNESS_TEST_FILES either hits the ci-coverage pin (exact deepEqual) or, for lib/harness
 * files, this check — never a silent skip.
 */
export function listHarnessTestFiles() {
  const missing = HARNESS_TEST_FILES.filter((f) => !existsSync(join(WEB_ROOT, f)));
  if (missing.length > 0) {
    throw new Error(`web test:harness: HARNESS_TEST_FILES entries missing on disk: ${missing.join(', ')}`);
  }
  const listed = new Set(HARNESS_TEST_FILES);
  const uncovered = listHarnessDirTestFiles().filter((f) => !listed.has(f));
  if (uncovered.length > 0) {
    throw new Error(
      `web test:harness: lib/harness test files not in HARNESS_TEST_FILES (add them explicitly): ${uncovered.join(', ')}`,
    );
  }
  return [...HARNESS_TEST_FILES];
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let files;
  try {
    files = listHarnessTestFiles();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  if (files.length === 0) {
    console.error('web test:harness: no test files found');
    process.exit(1);
  }
  const env = {
    ...process.env,
    DATABASE_URL: process.env.DATABASE_URL ?? 'postgres://ci:***@127.0.0.1:1/unused',
    REDIS_URL: process.env.REDIS_URL ?? 'redis://127.0.0.1:1',
  };
  const localTsx = join(WEB_ROOT, 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');
  const tsx = existsSync(localTsx) ? localTsx : 'tsx';
  console.log(`web test:harness: ${files.length} files (${files.join(', ')})`);
  const result = spawnSync(tsx, ['--test', ...process.argv.slice(2), ...files], {
    cwd: WEB_ROOT,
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
