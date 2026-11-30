/**
 * PTTP-4 (#369): a finished chat task stores its result, and both wake paths
 * (queueConciergeSignal and session.queueSignal) carry that text, redacted, with
 * a non-null threadId.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Agent } from '@tourbillon/db';
import { chatTaskFinishUpdate } from '@tourbillon/db';
import { queueConciergeSignal, taskProgressSignalPayload } from '@tourbillon/mastra/concierge-signal';
import { createChatRequestContext } from '../chat/registry';
import {
  createDeliver,
  taskWakeRequestContext,
  type DeliverDeps,
  type DeliverSession,
} from './task-progress-bridge';
import type { TaskProgressAgentRecord } from './task-progress-signals';

process.env.TOURBILLON_AGENT_TOKEN_SECRET ??= 'pttp4-pin-secret-0123456789abcdef0123456789abcdef';

const AGENT: TaskProgressAgentRecord = {
  id: 'agent-1',
  companyId: 'company-1',
  status: 'active',
  companyStatus: 'active',
};

/** createChatRequestContext only reads identity + runtime config. */
const CHAT_AGENT = {
  ...AGENT,
  runtimeConfig: {},
  adapterConfig: null,
} as unknown as Agent;

const SECRET = 'sk-live-abcdefghijklmnop';

class FakeThread {
  constructor(private id: string | null) {}
  getId(): string | null {
    return this.id;
  }
  switch(): Promise<void> {
    return Promise.resolve();
  }
}

class FakeSession implements DeliverSession {
  thread: FakeThread;
  calls: Array<{ contents: string; threadId: unknown }> = [];
  constructor(threadId: string | null) {
    this.thread = new FakeThread(threadId);
  }
  getCurrentRunId(): string | null {
    return null;
  }
  queueSignal(
    signal: { type: 'reactive'; tagName?: string; contents: string; id?: string },
    opts?: { requestContext?: { get: (key: string) => unknown } },
  ): Promise<void> {
    this.calls.push({
      contents: signal.contents,
      threadId: opts?.requestContext?.get('threadId'),
    });
    return Promise.resolve();
  }
}

function harness(existing: FakeSession | null) {
  const created: FakeSession[] = [];
  const deps: DeliverDeps = {
    resourceId: (agent) => `res:${agent.companyId}`,
    getOrCreateChatController: async () => ({
      getSessionByResource: async () => existing,
    }),
    getChatSession: async (_controller, _agent, opts) => {
      const session = new FakeSession(opts.threadId);
      created.push(session);
      return session;
    },
    requestContextFor: (_agent, threadId) => taskWakeRequestContext(CHAT_AGENT, threadId),
  };
  return { deliver: createDeliver(deps), created };
}

const doneEvent = {
  companyId: 'company-1',
  agentId: 'agent-1',
  chatTaskId: 'task-1',
  runId: 'run-1',
  title: 'Ship the runbook',
  stage: 'done' as const,
  status: 'succeeded' as const,
  detail: `shipped. key=${SECRET}`,
};

test('PTTP-4: a done settle writes result; a retry or a result-less done does not', () => {
  const now = new Date('2026-01-01T00:00:00.000Z');
  const done = chatTaskFinishUpdate({
    existingNotes: 'notes',
    status: 'done',
    result: '  the summary  ',
    now,
  });
  assert.equal(done.result, 'the summary');
  assert.equal(done.status, 'done');
  assert.equal(done.completedAt, now);
  const retry = chatTaskFinishUpdate({ existingNotes: null, status: 'pending', result: 'the summary', now });
  assert.equal('result' in retry, false);
  const bare = chatTaskFinishUpdate({ existingNotes: null, status: 'done', now });
  assert.equal('result' in bare, false);
});

test('PTTP-4: the done wake line carries the redacted result', () => {
  const payload = taskProgressSignalPayload(doneEvent);
  assert.match(payload.contents, /Result:/);
  assert.match(payload.contents, /\[redacted\]/);
  assert.equal(payload.contents.includes(SECRET), false);
  const titleOnly = taskProgressSignalPayload({ ...doneEvent, detail: undefined });
  assert.equal(titleOnly.contents, 'Background task done: "Ship the runbook".');
});

test('PTTP-4: createChatRequestContext sets threadId when one is passed', () => {
  const ctx = createChatRequestContext(CHAT_AGENT, { threadId: 'thread-9' });
  assert.equal(ctx.get('threadId'), 'thread-9');
  const bare = createChatRequestContext(CHAT_AGENT);
  assert.equal(bare.get('threadId'), undefined);
});

test('PTTP-4: queueConciergeSignal forwards requestContext to queueSignal', async () => {
  const seen: unknown[] = [];
  const session = {
    queueSignal: async (_signal: unknown, opts?: unknown) => {
      seen.push(opts);
    },
  };
  const ctx = createChatRequestContext(CHAT_AGENT, { threadId: 'thread-9' });
  await queueConciergeSignal(session, { contents: 'Background task done.' }, { requestContext: ctx });
  assert.equal(seen.length, 1);
  const opts = seen[0] as { requestContext: { get: (key: string) => unknown } };
  assert.equal(opts.requestContext.get('threadId'), 'thread-9');
  seen.length = 0;
  await queueConciergeSignal(session, { contents: 'no context' });
  assert.equal(seen[0], undefined);
});

test('PTTP-4: the live-session wake path queues the redacted result with a non-null threadId', async () => {
  const live = new FakeSession('thread-9');
  const h = harness(live);
  const payload = taskProgressSignalPayload(doneEvent);
  assert.equal(await h.deliver(AGENT, 'thread-9', payload, true), true);
  assert.equal(live.calls.length, 1);
  assert.equal(live.calls[0]?.threadId, 'thread-9');
  assert.match(live.calls[0]?.contents ?? '', /Result:/);
  assert.match(live.calls[0]?.contents ?? '', /\[redacted\]/);
  assert.equal((live.calls[0]?.contents ?? '').includes(SECRET), false);
  assert.equal(h.created.length, 0);
});

test('PTTP-4: production deliver builds the wake context from the thread id', () => {
  const src = readFileSync(new URL('./task-progress-bridge.ts', import.meta.url), 'utf8');
  assert.match(
    src,
    /requestContextFor:\s*\(agent, threadId\) =>\s*taskWakeRequestContext\(/,
  );
});

test('PTTP-4: the origin-session wake path queues the redacted result with a non-null threadId', async () => {
  const h = harness(null);
  const payload = taskProgressSignalPayload(doneEvent);
  assert.equal(await h.deliver(AGENT, 'thread-9', payload, true), true);
  assert.equal(h.created.length, 1);
  const call = h.created[0]?.calls[0];
  assert.equal(call?.threadId, 'thread-9');
  assert.match(call?.contents ?? '', /Result:/);
  assert.equal((call?.contents ?? '').includes(SECRET), false);
});
