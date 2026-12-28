/**
 * #389 AC1/AC2: exactly ONE "Background task started" per addMyTask.
 *
 * The runner's capped auto-retry re-queues a failed run to `pending` and the next
 * poll tick re-claims it. Before #389 the claim path emitted `started` on EVERY
 * claim, so the chat showed a second "Background task started" with no explicit
 * retry. The claim now emits the distinct `retrying` stage for attempts > 0, and
 * a terminal failure park is still reported as a failure, never as `started`/`done`.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { RunnableChatTaskRow } from '@tourbillon/db';
import {
  pollTaskRunner,
  type TaskRunnerDeps,
} from './task-runner';
import type { HeartbeatJobData } from '@tourbillon/shared';
import type { WakeResult } from './wake-runner';

function row(over: Partial<RunnableChatTaskRow> = {}): RunnableChatTaskRow {
  return {
    companyId: 'c',
    agentId: 'a',
    taskId: 't',
    title: 'Ship the runbook',
    notes: null,
    position: 0,
    attempts: 0,
    paused: false,
    sourceThreadId: null,
    agentName: 'Ada',
    agentUrlKey: 'ada',
    agentStatus: 'active',
    companyStatus: 'active',
    ...over,
  } as unknown as RunnableChatTaskRow;
}

function fakes(opts: {
  rows: RunnableChatTaskRow[];
  wake?: (job: HeartbeatJobData) => Promise<WakeResult>;
  readTaskState?: (companyId: string, agentId: string, taskId: string) => Promise<{ status: string; notes: string | null; result?: string | null } | null>;
}) {
  const f = {
    deps: null as unknown as TaskRunnerDeps,
    settles: [] as Array<{ taskId: string; status: string }>,
    events: [] as Array<{ stage: string; status: string }>,
  };
  f.deps = {
    db: null as unknown as TaskRunnerDeps['db'],
    listRunnable: async () => opts.rows,
    countActiveRuns: async () => ({ total: 0, task: 0 }),
    claim: async () => true,
    startWake: async (job) =>
      opts.wake ? opts.wake(job) : { runId: job.runId ?? '', status: 'succeeded' },
    settle: async (taskId, status) => {
      f.settles.push({ taskId, status });
    },
    emitProgress: (event) => {
      f.events.push({ stage: event.stage, status: event.status });
    },
    ...(opts.readTaskState ? { readTaskState: opts.readTaskState } : {}),
  };
  return f;
}

const drain = (s: Awaited<ReturnType<typeof pollTaskRunner>>) =>
  Promise.all(s.started.map((x) => x.done));

describe('task-runner-389', () => {
  it('AC1: the first claim (attempts 0) emits exactly one started, no retrying', async () => {
    const f = fakes({ rows: [row({ taskId: 't-first', attempts: 0 })] });
    await drain(await pollTaskRunner(f.deps, { maxConcurrentRuns: 2 }));
    assert.equal(
      f.events.filter((e) => e.stage === 'started').length,
      1,
      'the first claim emits the one started',
    );
    assert.equal(
      f.events.some((e) => e.stage === 'retrying'),
      false,
      'a first claim is never a retry',
    );
  });

  it('AC1: a retry re-claim (attempts > 0) emits retrying, never a second started', async () => {
    const f = fakes({ rows: [row({ taskId: 't-retry', attempts: 1 })] });
    await drain(await pollTaskRunner(f.deps, { maxConcurrentRuns: 2 }));
    assert.equal(
      f.events.filter((e) => e.stage === 'started').length,
      0,
      'a retry must not emit a second started (#389 AC1)',
    );
    assert.ok(
      f.events.some((e) => e.stage === 'retrying'),
      'the retry claim emits the distinct retrying stage',
    );
  });

  it('AC1/AC2: a retry that fails terminally reports the failure, never started or done', async () => {
    const f = fakes({
      rows: [row({ taskId: 't-park', attempts: 1 })],
      wake: async (job) => ({
        runId: job.runId ?? '',
        status: 'failed',
        errorText: 'model 500',
      }),
      readTaskState: async () => ({
        status: 'waiting_on_user',
        notes:
          'failure: [runner] Run Task parked as a runner FAILURE (wake failed: model 500) — not a user-input ask.',
        result: null,
      }),
    });
    await drain(await pollTaskRunner(f.deps, { maxConcurrentRuns: 2 }));
    assert.equal(f.settles[0]!.status, 'waiting_on_user', 'attempt 2 of 2 parks (#340)');
    assert.equal(
      f.events.filter((e) => e.stage === 'started').length,
      0,
      'no started anywhere in a retry cycle',
    );
    assert.ok(f.events.some((e) => e.stage === 'retrying'), 'the retry claim is visible');
    const settleEv = f.events.at(-1)!;
    assert.notEqual(settleEv.stage, 'done', 'a failed park is never announced as done');
    assert.equal(settleEv.stage, 'failed', 'the terminal park reports the failed stage');
  });
});
