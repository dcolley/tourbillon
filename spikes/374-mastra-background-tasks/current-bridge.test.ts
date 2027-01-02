/**
 * SPIKE #374 only. Throwaway proof of the current concierge bridge on main b5ca128.
 * Does not change production chat files. Not the #369 implementation.
 *
 * Run via spikes/374-mastra-background-tasks/run.sh (DATABASE_URL must be set
 * before this module loads — @tourbillon/db validates it at import).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  queueConciergeSignal,
  taskProgressSignalPayload,
} from '@tourbillon/mastra/concierge-signal';
import { TripwireDetector } from '@tourbillon/mastra';
import {
  handleTaskProgressEvent,
  isSubstantiveRunnerReply,
  taskProgressClaimKey,
  type TaskProgressEvent,
} from '../../apps/web/lib/assistant/task-progress-signals.ts';
import { taskRunSettleProgressEvent } from '../../packages/scheduler/src/task-runner.ts';
import { raceStreamWithAbort } from '../../packages/scheduler/src/wake-runner.ts';
import { connection } from '../../packages/scheduler/src/redis.ts';
import { redisPub } from '../../packages/scheduler/src/redis-pub.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');

after(async () => {
  await Promise.allSettled([redisPub.quit(), connection.quit()]);
});

function event(over: Partial<TaskProgressEvent> = {}): TaskProgressEvent {
  return {
    companyId: 'c',
    agentId: 'a',
    chatTaskId: 'task-1',
    runId: 'run-1',
    stage: 'done',
    status: 'succeeded',
    title: 'Search AI news',
    ...over,
  };
}

test('tool-path and started persist without a model turn; runner reactive stages wake', async () => {
  const wakes: Array<{ stage: string; source?: string; wake: boolean }> = [];
  const deps = {
    claimEvent: async () => true,
    getAgent: async () => ({
      id: 'a',
      companyId: 'c',
      status: 'active',
      companyStatus: 'active',
      runtimeConfig: {},
    }),
    getTaskOrigin: async () => ({ threadId: 'thread-1' }),
    deliver: async (
      _agent: unknown,
      _threadId: string,
      _payload: unknown,
      wake: boolean,
    ) => {
      return true;
    },
  };
  // Re-bind deliver so each call records the event under test.
  const run = async (e: TaskProgressEvent) => {
    const local = {
      ...deps,
      deliver: async (_a: unknown, _t: string, _p: unknown, wake: boolean) => {
        wakes.push({ stage: e.stage, source: e.source, wake });
        return true;
      },
    };
    return handleTaskProgressEvent(local, e);
  };

  assert.equal(await run(event({ stage: 'started', status: 'running' })), 'queued');
  assert.equal(await run(event({ source: 'tool', stage: 'done', status: 'succeeded' })), 'queued');
  assert.equal(
    await run(event({ source: 'tool', stage: 'waiting_on_user', status: 'succeeded', detail: 'ask: prod or staging?' })),
    'queued',
  );
  assert.equal(await run(event({ stage: 'done', status: 'succeeded' })), 'queued');
  assert.equal(await run(event({ stage: 'waiting_on_user', status: 'succeeded', runId: 'run-ask', detail: 'ask: prod or staging?' })), 'queued');
  assert.equal(await run(event({ stage: 'failed', status: 'failed', runId: 'run-fail', detail: 'runner exploded' })), 'queued');
  assert.equal(await run(event({ stage: 'needs_review', status: 'failed', runId: 'run-review' })), 'queued');

  assert.deepEqual(
    wakes.map((w) => w.wake),
    [false, false, false, true, true, true, true],
  );
});

test('a done settle with notes still emits a title-only line and collapses with the tool claim', async () => {
  const settled = await taskRunSettleProgressEvent({
    companyId: 'c',
    agentId: 'a',
    chatTaskId: 'task-1',
    runId: 'run-1',
    title: 'Search AI news',
    settle: 'done',
    wakeStatus: 'succeeded',
    readTaskState: async () => ({
      status: 'done',
      notes: 'RESULT_SUMMARY: five lines about ai',
    }),
  });
  assert.equal(settled.stage, 'done');
  assert.equal(settled.detail, undefined);
  assert.equal(isSubstantiveRunnerReply(settled), false);

  const payload = taskProgressSignalPayload(settled);
  assert.equal(payload.contents, 'Background task done: "Search AI news".');
  assert.equal(payload.contents.includes('RESULT_SUMMARY'), false);

  // Even a caller-supplied detail is not copied into the done line.
  const withDetail = taskProgressSignalPayload({ ...settled, detail: 'RESULT_SUMMARY: five lines about ai' });
  assert.equal(withDetail.contents, 'Background task done: "Search AI news".');

  const toolDone = event({ source: 'tool', stage: 'done', status: 'succeeded' });
  assert.equal(taskProgressClaimKey(settled), taskProgressClaimKey(toolDone));

  const substantive = event({
    stage: 'waiting_on_user',
    status: 'succeeded',
    detail: 'ask: prod or staging?',
  });
  assert.equal(isSubstantiveRunnerReply(substantive), true);
  assert.notEqual(taskProgressClaimKey(substantive), taskProgressClaimKey({ ...substantive, source: 'tool' }));
  assert.match(taskProgressSignalPayload(substantive).contents, /prod or staging/);
});

test('raceStreamWithAbort awaits output.text and returns only runId', async () => {
  let cleaned = false;
  let seenRunId: string | undefined;
  const answer = 'THE MODEL ANSWER that the runner must not drop';
  const out = await raceStreamWithAbort({
    streamFn: async () => ({
      runId: 'run-text',
      output: { text: Promise.resolve(answer) },
      cleanup: () => {
        cleaned = true;
      },
    }),
    abortSignal: new AbortController().signal,
    tripwireDetector: new TripwireDetector('run-text'),
    onStreamResult: (streamed) => {
      seenRunId = streamed.runId;
    },
  });
  assert.equal(cleaned, true);
  assert.equal(seenRunId, 'run-text');
  // The race consumes output.text then clears its local stream handle, so the
  // return value is only { runId: 'unknown' }. The text is not returned.
  assert.deepEqual(out, { runId: 'unknown' });
  assert.equal(JSON.stringify(out).includes(answer), false);
  assert.equal('text' in out, false);
});

test('WakeResult has no output field and a successful wake returns status only', () => {
  const src = readFileSync(path.join(repo, 'packages/scheduler/src/wake-runner.ts'), 'utf8');
  const start = src.indexOf('export interface WakeResult');
  assert.ok(start > 0);
  const iface = src.slice(start, src.indexOf('}', start) + 1);
  assert.match(iface, /runId: string/);
  assert.match(iface, /status: 'succeeded' \| 'failed' \| 'skipped'/);
  assert.match(iface, /errorText\?: string/);
  assert.equal(iface.includes('output'), false);
  assert.match(src, /return \{ runId, status: 'succeeded' \}/);

  const runner = readFileSync(path.join(repo, 'packages/scheduler/src/task-runner.ts'), 'utf8');
  assert.match(runner, /note: settle === 'done' \? null : result\.errorText \?\? null/);
  // Success settle note is result.errorText (undefined on success), never a model answer.
  assert.match(runner, /: result\.errorText;/);
});

test('queueConciergeSignal calls queueSignal with no requestContext', async () => {
  const calls: Array<{ argc: number; keys: string[] }> = [];
  await queueConciergeSignal(
    {
      queueSignal: (signal: { contents: string }, opts?: Record<string, unknown>) => {
        calls.push({
          argc: opts === undefined ? 1 : 2,
          keys: opts ? Object.keys(opts) : [],
        });
        assert.equal(signal.contents.includes('done'), true);
      },
    },
    { tagName: 'task-progress', contents: 'Background task done: "Search AI news".' },
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.argc, 1);
  assert.deepEqual(calls[0]!.keys, []);
});
