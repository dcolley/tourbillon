/**
 * PTTP-4 MUST-S2: the production wake context is built per origin thread.
 * Key set matches a normal chat turn that was given the same thread id.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import type { Agent } from '@tourbillon/db';
import { createChatRequestContext } from '../chat/registry';
import { productionRequestContextFor, taskWakeRequestContext } from './task-progress-bridge';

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
