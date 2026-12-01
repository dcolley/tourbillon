/**
 * PTTP-4 (#369): a successful Run Task settle stores the wake's final output and
 * the progress event carries it as detail so the concierge can report what finished.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { pollTaskRunner, taskRunSettleProgressEvent, type TaskRunnerDeps } from './task-runner';
import { assistantTextFromControllerEvent } from './task-result-text';
import type { RunnableChatTaskRow } from '@tourbillon/db';
import type { HeartbeatJobData } from '@tourbillon/shared';
import type { WakeResult } from './wake-runner';
import type { ChatTaskProgressEvent } from './task-runner';

process.env.DATABASE_URL ??= 'postgres://unused@127.0.0.1:1/unused';

function row(): RunnableChatTaskRow {
  return {
    taskId: 't1',
    companyId: 'company-1',
    agentId: 'agent-1',
    title: 'Ship the runbook',
    notes: null,
    position: 0,
    attempts: 0,
    paused: false,
    sourceThreadId: 'thread-9',
    agentName: 'Ada',
    agentUrlKey: 'ada',
    agentStatus: 'active',
    companyStatus: 'active',
    companySettings: null,
  };
}

test('PTTP-4: a succeeded wake persists its output and the progress event carries it', async () => {
  const settles: Array<{ taskId: string; status: string; note?: string; result?: string | null }> = [];
  const progress: ChatTaskProgressEvent[] = [];
  const deps: TaskRunnerDeps = {
    db: null as unknown as TaskRunnerDeps['db'],
    listRunnable: async () => [row()],
    countActiveRuns: async () => ({ total: 0, task: 0 }),
    claim: async () => true,
    startWake: async (job: HeartbeatJobData): Promise<WakeResult> => ({
      runId: job.runId ?? 'run-1',
      status: 'succeeded',
      outputText: 'the summary',
    }),
    settle: async (taskId, status, note, result) => {
      settles.push({ taskId, status, note, result });
    },
    emitProgress: (event) => {
      progress.push(event);
    },
    readTaskState: async () => ({ status: 'done', notes: null, result: 'the summary' }),
  };
  const summary = await pollTaskRunner(deps, { maxConcurrentRuns: 2, taskCap: 2 });
  await Promise.all(summary.started.map((started) => started.done));
  assert.equal(settles.length, 1);
  assert.equal(settles[0]?.status, 'done');
  assert.equal(settles[0]?.result, 'the summary');
  const done = progress.find((event) => event.stage === 'done');
  assert.equal(done?.detail, 'the summary');
});

test('PTTP-4: with no stored row the wake output still rides the done event', async () => {
  const event = await taskRunSettleProgressEvent({
    companyId: 'c1',
    agentId: 'a1',
    chatTaskId: 't1',
    runId: 'r1',
    title: 'Ship it',
    settle: 'done',
    wakeStatus: 'succeeded',
    resultText: 'the summary',
  });
  assert.equal(event.stage, 'done');
  assert.equal(event.detail, 'the summary');
  const bare = await taskRunSettleProgressEvent({
    companyId: 'c1',
    agentId: 'a1',
    chatTaskId: 't1',
    runId: 'r1',
    title: 'Ship it',
    settle: 'done',
    wakeStatus: 'succeeded',
  });
  assert.equal(bare.detail, undefined);
});

test('PTTP-4: harness message events yield the assistant text', () => {
  assert.equal(
    assistantTextFromControllerEvent({
      type: 'message_update',
      message: { role: 'assistant', content: [{ type: 'text', text: 'the summary' }] },
    }),
    'the summary',
  );
  assert.equal(
    assistantTextFromControllerEvent({
      type: 'message_update',
      message: { role: 'user', content: 'not the result' },
    }),
    undefined,
  );
  assert.equal(assistantTextFromControllerEvent({ type: 'tool_call' }), undefined);
});
