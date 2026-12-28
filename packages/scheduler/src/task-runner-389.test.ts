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
    events: [] as Array<{ stage: string; status: string; detail?: string }>,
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
      f.events.push({ stage: event.stage, status: event.status, detail: event.detail });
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

  // #397 review (RB-4 rev3 / MUST-M2): the settle detail is redacted on the margined
  // window BEFORE the 300-char cut. A secret straddling the cut must never reach the
  // payload as a truncated prefix the redaction regex cannot match — AC2 interpolates
  // this detail into user-visible chat copy, so the old slice-first order was the
  // disclosure surface. The concierge-signal redaction cell only covers a fully
  // contained secret; these prove the straddle at the runner emit site.
  const STRADDLE_TAIL = 'K'.repeat(40);

  it('RB-4: a needs_review detail whose secret straddles the 300-char cut is redacted, not leaked as a prefix', async () => {
    // The key is space-delimited (as in real error text: "… failed: sk-…") and starts
    // at 292: slice(0,300) would leave `sk-KKKKK` — below the 8-char minimum of the
    // sk- rule, so a slice-first redactor cannot match it.
    const errorText = 'x'.repeat(291) + ' ' + 'sk-' + STRADDLE_TAIL;
    const f = fakes({
      rows: [row({ taskId: 't-straddle-pending', attempts: 0 })],
      wake: async (job) => ({ runId: job.runId ?? '', status: 'failed', errorText }),
      readTaskState: async () => ({ status: 'pending', notes: null, result: null }),
    });
    await drain(await pollTaskRunner(f.deps, { maxConcurrentRuns: 2 }));
    const settleEv = f.events.at(-1)!;
    assert.equal(settleEv.stage, 'needs_review', 'the re-queued failed run reads as needs_review');
    const detail = settleEv.detail ?? '';
    assert.equal(detail.includes('sk-'), false, 'no secret prefix of any length reaches the payload');
    assert.equal(/sk-[A-Za-z0-9_-]{1,}/.test(detail), false, 'the straddling key is never emitted, truncated or whole');
    assert.ok(detail.length <= 300, 'the detail stays clamped');
  });

  it('RB-4: a terminal failed park whose stored failure note straddles the cut is redacted too', async () => {
    // The stored `failure:` note embeds the same errorText; the extracted note line is
    // what the failed stage interpolates, so it gets the same redact-before-cut order.
    // The key straddles the 300-char cut of the extracted line (~59-char prefix).
    const errorText = 'x'.repeat(234) + ' ' + 'sk-' + STRADDLE_TAIL;
    const f = fakes({
      rows: [row({ taskId: 't-straddle-park', attempts: 1 })],
      wake: async (job) => ({ runId: job.runId ?? '', status: 'failed', errorText }),
      readTaskState: async () => ({
        status: 'waiting_on_user',
        notes: `failure: [runner] Run Task parked as a runner FAILURE (wake failed: ${errorText}) — not a user-input ask.`,
        result: null,
      }),
    });
    await drain(await pollTaskRunner(f.deps, { maxConcurrentRuns: 2 }));
    const settleEv = f.events.at(-1)!;
    assert.equal(settleEv.stage, 'failed', 'attempt 2 of 2 parks terminally');
    const detail = settleEv.detail ?? '';
    assert.equal(detail.includes('sk-'), false, 'the stored failure note leaks no secret prefix');
    assert.ok(detail.length <= 300, 'the detail stays clamped');
    assert.ok(detail.includes('[runner]'), 'the park reason itself still renders');
  });
});
