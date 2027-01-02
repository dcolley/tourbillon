/**
 * S4 (#196 soft-pack): the SSE channel contract for Run Task progress chips.
 *
 * The scheduler publishes `{ type: 'chat_task_progress', ...ChatTaskProgressEvent }` and the
 * web bridge parses exactly that — but for most of #196 the shared enum still said the old,
 * never-emitted `task_run_update`. This file is the type-level guard: it must FAIL TO COMPILE
 * if `chat_task_progress` stops being a member of SSEEventType, or if the drifted
 * `task_run_update` name comes back. The runtime asserts keep the pinned constant honest.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TASK_PROGRESS_SSE_TYPE,
  TASK_PROGRESS_STATUSES,
  isTaskProgressStatus,
  TASK_PROGRESS_STAGES,
  isTaskProgressStage,
  type SSEEvent,
  type SSEEventType,
  type TaskProgressStatus,
  type TaskProgressStage,
} from './types';

// Type level (compile gate): the pinned constant must be a member of the enum...
type IsMember = typeof TASK_PROGRESS_SSE_TYPE extends SSEEventType ? true : never;
const member: IsMember = true;
// ...and the old drifted name must NOT be a member again.
type IsGone = Extract<SSEEventType, 'task_run_update'> extends never ? true : never;
const gone: IsGone = true;
void member;
void gone;

test('S4: chat_task_progress is the one SSE type for Run Task progress (SSEEventType contract)', () => {
  assert.equal(TASK_PROGRESS_SSE_TYPE, 'chat_task_progress');
  // The enum member is usable on the shared envelope (assignment IS the check).
  const event: SSEEvent = {
    type: TASK_PROGRESS_SSE_TYPE,
    companyId: 'company-1',
    agentId: 'agent-1',
    runId: 'run-1',
    timestamp: new Date().toISOString(),
  };
  assert.equal(event.type, 'chat_task_progress');
  // Every SSEEventType literal the UI routes on is still present (no accidental removals).
  const kinds: SSEEventType[] = [
    'heartbeat.started',
    'heartbeat.completed',
    'heartbeat.failed',
    'chat_task_progress',
    'agent.budget_exceeded',
    'issue.status_changed',
    'issue.assigned',
    'approval.created',
    'approval.decided',
  ];
  assert.equal(kinds.length, 9);
});

// ─── S307-S2 (#304 softs): the ONE chat_task_progress status union ────────────────────────

// Type level (compile gate): exhaustive map over the union - dropping a word from
// TASK_PROGRESS_STATUSES makes tsc --noEmit RED here on the excess key, adding one goes RED on
// the missing key (tsx strips types at test time, so this is the type-check gate, not a
// runtime assertion).
const statusCoverage: Record<TaskProgressStatus, true> = {
  running: true,
  succeeded: true,
  failed: true,
  skipped: true,
};
void statusCoverage;

test('S307-S2: TASK_PROGRESS_STATUSES is exactly the four publishable words; guard agrees with the tuple', () => {
  // Hard-coded expectation (NOT derived from the tuple) so shrinking the SHARED union goes RED
  // here, not silently with it. The four are what task-runner can publish: 'running' for
  // started, WakeResult.status (succeeded | failed | skipped) for done / needs_review.
  assert.deepEqual([...TASK_PROGRESS_STATUSES].sort(), ['failed', 'running', 'skipped', 'succeeded']);
  for (const status of ['running', 'succeeded', 'failed', 'skipped'] as const) {
    assert.equal(isTaskProgressStatus(status), true, `${status} must be accepted`);
  }
  // coalesced/cancelled stay heartbeat_runs ROW statuses (S304-S2 asymmetry), and so does junk.
  for (const not of ['coalesced', 'cancelled', 'pending', '', 'Running', 1, null, undefined]) {
    assert.equal(isTaskProgressStatus(not), false, `${String(not)} must be rejected`);
  }
});

// ─── #339: the ONE chat_task_progress stage union ────────────────────────────

// Type level (compile gate): exhaustive map over the stage union — dropping a word from
// TASK_PROGRESS_STAGES goes RED here on the excess key, adding one goes RED on the missing key.
const stageCoverage: Record<TaskProgressStage, true> = {
  started: true,
  retrying: true,
  done: true,
  needs_review: true,
  waiting_on_user: true,
  failed: true,
};
void stageCoverage;

test('#339: TASK_PROGRESS_STAGES is exactly the publishable stages; guard agrees with the tuple', () => {
  // Hard-coded (NOT derived) so shrinking/growing the SHARED union goes RED here. #339 added
  // waiting_on_user (relay the stated ask) + failed (runner-failure park, #340 honesty);
  // "blocked" from the issue maps onto waiting_on_user (chat_tasks has no blocked status).
  // #389 added retrying (the capped auto-retry re-claim — never a second `started`).
  assert.deepEqual(
    [...TASK_PROGRESS_STAGES].sort(),
    ['done', 'failed', 'needs_review', 'retrying', 'started', 'waiting_on_user'],
  );
  for (const stage of TASK_PROGRESS_STAGES) {
    assert.equal(isTaskProgressStage(stage), true, `${stage} must be accepted`);
  }
  for (const not of ['blocked', 'cancelled', 'parked', '', 'Started', 1, null, undefined]) {
    assert.equal(isTaskProgressStage(not), false, `${String(not)} must be rejected`);
  }
});
