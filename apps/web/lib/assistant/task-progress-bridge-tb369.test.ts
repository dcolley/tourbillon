/**
 * PTTP-4 MUST-S2: the production wake context is built per origin thread.
 * Key set matches a normal chat turn that was given the same thread id.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Agent } from '@tourbillon/db';
import { createChatRequestContext } from '../chat/registry';
import { productionRequestContextFor, taskProgressNoticePoke, taskWakeRequestContext } from './task-progress-bridge';
import { handleTaskProgressEvent, type TaskProgressEvent } from './task-progress-signals';

process.env.TOURBILLON_AGENT_TOKEN_SECRET ??= 'pttp4-pin-secret-0123456789abcdef0123456789abcdef';

const agent = {
  id: 'agent-1',
  companyId: 'company-1',
  status: 'active',
  runtimeConfig: {},
  adapterConfig: null,
} as unknown as Agent;

function keys(ctx: { keys?: () => Iterable<string> }): string[] {
  return [...(ctx.keys?.() ?? [])].sort();
}


// PTTP-4 (TB-384 MUST-O): the transient done-with-result stores NO notice row, so the poke
// is the ONLY producer of the live busy marker. Pin both halves of the real producer:
// handleTaskProgressEvent must pass resultWake to notify exactly for transient-done-with-
// result, and the poke builder must put resultWake+taskId on the wire only then.
const oAgent = {
  id: 'agent-1', companyId: 'co-1', status: 'active', companyStatus: 'active', runtimeConfig: {},
};
const oBase: TaskProgressEvent = {
  companyId: 'co-1', agentId: 'agent-1', chatTaskId: 'task-1', runId: 'run-1',
  stage: 'done', status: 'succeeded', title: 'Ship the runbook', detail: 'RESULT-ALPHA ok',
};
function oDeps(pokes: Array<{ threadId: string; info?: { resultWake?: boolean } }>) {
  return {
    getAgent: async () => oAgent,
    getTaskOrigin: async () => ({ threadId: 'thread-origin' }),
    claimEvent: async () => true,
    deliver: async () => true,
    toolLineLanded: async () => true,
    notify: async (_event: TaskProgressEvent, threadId: string, info?: { resultWake?: boolean }) => {
      pokes.push({ threadId, info });
    },
  };
}

test('MUST-O: transient done-with-result notify carries resultWake; tool line and no-detail done do not', async () => {
  const pokes: Array<{ threadId: string; info?: { resultWake?: boolean } }> = [];
  assert.equal(await handleTaskProgressEvent(oDeps(pokes), oBase), 'queued');
  assert.equal(pokes[0]?.info?.resultWake, true, 'transient done-with-result sets resultWake');
  pokes.length = 0;
  await handleTaskProgressEvent(oDeps(pokes), { ...oBase, chatTaskId: 'task-2', source: 'tool' });
  assert.equal(pokes[0]?.info?.resultWake, undefined, 'tool-sourced line never sets resultWake');
  pokes.length = 0;
  await handleTaskProgressEvent(oDeps(pokes), { ...oBase, chatTaskId: 'task-3', detail: undefined });
  assert.equal(pokes[0]?.info?.resultWake, undefined, 'done without a result never sets resultWake');
});

test('MUST-O: taskProgressNoticePoke carries resultWake+taskId only when told', async () => {
  const on = await taskProgressNoticePoke(oBase, 'thread-1', { resultWake: true });
  assert.equal(on.resultWake, true);
  assert.equal(on.taskId, 'task-1');
  assert.equal(on.stage, 'done');
  const off = await taskProgressNoticePoke(oBase, 'thread-1');
  assert.equal('resultWake' in off, false, 'stored-row pokes stay flagless');
  assert.equal('taskId' in off, false);
});

test('MUST-S2: two origin threads get distinct threadIds and the same key set', async () => {
  const originA = await productionRequestContextFor(agent, 'origin-a');
  const originB = await productionRequestContextFor(agent, 'origin-b');
  const normal = createChatRequestContext(agent, { threadId: 'origin-a' });
  assert.equal(originA.get('threadId'), 'origin-a');
  assert.equal(originB.get('threadId'), 'origin-b');
  assert.equal(originA.get('agentId'), 'agent-1');
  assert.equal(originA.get('companyId'), 'company-1');
  assert.notEqual(originA, originB);
  assert.deepEqual(keys(originA), keys(originB));
  assert.deepEqual(keys(originA), keys(normal));
  const viaWake = await taskWakeRequestContext(agent, 'origin-b');
  assert.equal(viaWake.get('threadId'), 'origin-b');
  assert.deepEqual(keys(viaWake), keys(normal));
});
