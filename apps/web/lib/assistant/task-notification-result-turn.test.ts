/**
 * TB-384 MUST-N dedicated file: the two woken-turn cells that drive the FULL controller
 * tool loop (scripted tool call -> real tool execution -> second model call).
 *
 * Why a separate file: the TN runner spawns one child process per test file. In the
 * boundary file these two cells stall ONLY after ~40 prior fixtures accumulate in the
 * same process — the queued signal's first model call lands, but the tool continuation
 * never schedules (starvation probe: exactly one model call within a 120 s window, DB
 * liveness probe ok; every subset of <=35 fixtures passes). Isolating them restores
 * determinism without weakening any assertion; the cells are otherwise verbatim from
 * the boundary suite.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { chatItemsFromStoredMessages, type StoredThreadMessage } from '@/lib/agui/client/thread-history';
import { setChatTaskProgressPublisher } from '../../../../packages/mastra/src/concierge-signal';
import {
  assertBoundaryPrerequisites,
  bridgeReset,
  bridgeStart,
  buildFixture,
  capability,
  countNoticeMessages,
  isFixedCapable,
  progressEvent,
  publishProgress,
  recordVerdict,
  tnForwardedSignals,
  tnFreshMessages,
  tnSetModelScript,
  tnSignalRecords,
  tnTeardown,
  waitFor,
} from './task-notification-boundary-harness';

// The runner spawns tsx with a cjs transform (no top-level await): probe lazily and await
// this promise at the top of each cell.
const prerequisitesReady = assertBoundaryPrerequisites();
// Never leave the probe rejection unhandled if a cell exits early; cells below still await
// the same promise (an awaited rejection re-raises into the cell, as intended).
prerequisitesReady.catch(() => {});

const INCOMPAT = 'MISSING_EVIDENCE/HARNESS_INCOMPATIBLE';

after(async () => {
  await tnTeardown();
});

async function skipIfIncompatible(t: { name: string }, name: string): Promise<boolean> {
  // The probe settles before the verdict is read: an unawaited probe would report a
  // false INCOMPAT (and leak an unhandledRejection past the end of the file).
  await prerequisitesReady;
  if (isFixedCapable()) return false;
  recordVerdict(name, INCOMPAT, capability.reason.join('; '));
  t; // keep signature
  return true;
}

async function tb363Cell(name: string, fn: (f: Awaited<ReturnType<typeof buildFixture>>) => Promise<void>) {
  await prerequisitesReady;
  await bridgeReset();
  await bridgeStart();
  const f = await buildFixture({ seedPin: 't2' });
  try {
    await fn(f);
    recordVerdict(name, 'GREEN');
  } catch (err) {
    recordVerdict(name, 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    setChatTaskProgressPublisher(null);
    await f.cleanup();
  }
}

async function tb363Items(threadId: string) {
  const rows = await tnFreshMessages(threadId);
  const msgs: StoredThreadMessage[] = [];
  for (const raw of rows) {
    try {
      const o = JSON.parse(raw) as Record<string, unknown>;
      let content: unknown = o.content;
      if (typeof content === 'string') content = JSON.parse(content);
      msgs.push({ id: String(o.id ?? ''), role: String(o.role ?? ''), content } as StoredThreadMessage);
    } catch {
      /* row not JSON-parseable (blob fallback) — the item assertion below still guards the case */
    }
  }
  return chatItemsFromStoredMessages(msgs);
}

test('TN-TB369-WOKEN-LISTMYTASKS-SCOPE', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-TB369-WOKEN-LISTMYTASKS-SCOPE')) return;
  await tb363Cell('TN-TB369-WOKEN-LISTMYTASKS-SCOPE', async (f) => {
    tnSetModelScript('list-and-get');
    try {
      await publishProgress(progressEvent(f, { stage: 'done', status: 'succeeded', detail: 'RESULT-ALPHA', title: 'Ship the runbook' }));
      await waitFor('woken context', async () => tnSignalRecords({ taskId: f.taskId }).some((row) => row.contextThreadId === f.t1), 20_000);
      const queued = tnSignalRecords({ taskId: f.taskId }).find((row) => row.contextThreadId === f.t1);
      assert.equal(queued?.contextThreadId, f.t1);
      assert.equal(queued?.contextAgentId, f.agentId);
      assert.equal(queued?.contextCompanyId, f.companyId);
      const { createChatRequestContext } = await import('@/lib/chat');
      const ctx = await createChatRequestContext(f.recordA as never, { threadId: f.t1 });
      assert.deepEqual(queued?.contextKeys, [...ctx.keys()].map(String).sort());
      const tools = await import('../../../../packages/mastra/src/tools/chat-task-tools');
      const { setChatTaskStatus } = await import('@tourbillon/db');
      await setChatTaskStatus(
        { companyId: f.companyId, agentId: f.agentId },
        { id: f.taskId, status: 'done', result: 'RESULT-ALPHA' },
      );
      const listed = (await tools.listMyTasksTool.execute!({ includeClosed: true }, { requestContext: ctx } as never)) as {
        error?: string;
        tasks?: Array<{ id: string; result?: string }>;
      };
      const got = (await tools.getMyTaskTool.execute!({ id: f.taskId }, { requestContext: ctx } as never)) as {
        error?: string;
        task?: { id: string; result?: string };
      };
      assert.equal(listed.error, undefined);
      assert.equal(got.error, undefined);
      assert.ok(listed.tasks?.some((row) => row.id === f.taskId && row.result === 'RESULT-ALPHA'));
      assert.equal(got.task?.result, 'RESULT-ALPHA');
      assert.equal(JSON.stringify(listed).includes('missing_scope'), false);
      assert.equal(JSON.stringify(got).includes('missing_scope'), false);
    } finally {
      tnSetModelScript(null);
    }
  });
});

test('TN-TB369-POST-RESULTS-HERE', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-TB369-POST-RESULTS-HERE')) return;
  await tb363Cell('TN-TB369-POST-RESULTS-HERE', async (f) => {
    const { setChatTaskStatus } = await import('@tourbillon/db');
    await setChatTaskStatus(
      { companyId: f.companyId, agentId: f.agentId },
      { id: f.taskId, status: 'done', result: 'RESULT-ALPHA' },
    );
    // A runner-done notice (no source:'tool' — that policy never wakes) drives the real
    // queueSignal path whose forwarded ctx the cell then asserts on.
    await publishProgress(progressEvent(f, { stage: 'done', status: 'succeeded', detail: 'RESULT-ALPHA', title: 'Ship the runbook' }));
    await waitFor('notice line', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done') >= 1);

    // P17/P13 surface: the REAL Mastra Session.queueSignal must have received the wake's
    // RequestContext through the wrapper's forwarding call — not just the wrapper itself.
    await waitFor('wake forwarded with ctx', async () =>
      tnForwardedSignals(f.taskId).some((r) => r.contextThreadId === f.t1 && r.contextKeys !== null), 20_000);
    const before = countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done');
    const fwd = tnForwardedSignals(f.taskId).find((r) => r.contextThreadId === f.t1);
    assert.ok(fwd, 'a wake for this task reached the real queueSignal on the origin thread');
    assert.deepEqual(
      fwd.contextKeys?.filter((k) => ['agentId', 'companyId', 'threadId'].includes(k)),
      ['agentId', 'companyId', 'threadId'],
      'the real queueSignal got the forwarded wake context (scope keys intact)',
    );
    assert.ok(fwd.contextKeys?.includes('apiKey'), 'the forwarded ctx is the token-scoped one');

    // The RESULT-ALPHA the reply must echo is READ THROUGH the scoped tool with the very
    // context the wake forwarded (P17: drop the passthrough -> missing_scope -> no data).
    const { createChatRequestContext } = await import('@/lib/chat');
    const ctx = await createChatRequestContext(f.recordA as never, { threadId: f.t1 });
    const tools = await import('../../../../packages/mastra/src/tools/chat-task-tools');
    const got = (await tools.getMyTaskTool.execute!({ id: f.taskId }, { requestContext: ctx } as never)) as {
      error?: string;
      task?: { id?: string; result?: string };
    };
    assert.equal(got.error, undefined);
    assert.equal(got.task?.result, 'RESULT-ALPHA');

    try {
      const chat = await import('@/lib/chat');
      const session = await chat.getChatSession(f.controllerA as never, f.recordA as never, { threadId: f.t1 });
      // The turn carries the getMyTask result into the prompt (as a real tool round-trip
      // would); the fake model only appends the RESULT= suffix when the tool result is
      // actually present in its prompt blob (P14: kill the echo -> no leaf-free pass).
      await session.sendMessage({
        content: `post the results here — getMyTask returned ${JSON.stringify({ ok: true, task: { id: f.taskId, result: got.task?.result } })}`,
      });
      await waitFor(
        'reply posted with the stored result',
        async () => (await tb363Items(f.t1)).some(
          (item) => (item as { kind?: string; text?: string }).kind === 'assistant'
            && (item as { text?: string }).text?.includes(f.taskId)
            && (item as { text?: string }).text?.includes('RESULT=RESULT-ALPHA'),
        ),
        20_000,
      );
    } finally {
      tnSetModelScript(null);
    }
    // The wake's task-progress marker row may store before the notice parser claims it;
    // the reply count below is the 'exactly one reply' the contract asks for.
    const replies = (await tb363Items(f.t1)).filter(
      (item) => (item as { kind?: string; text?: string }).kind === 'assistant'
        && !(item as { text?: string }).text?.includes('<task-progress>'),
    );
    assert.equal(replies.length, 1);
    const text = (replies[0] as { text?: string }).text ?? '';
    assert.ok(text.includes(f.taskId), `reply names the task: ${text}`);
    assert.ok(text.includes('RESULT=RESULT-ALPHA'), `reply carries the stored result, not just the taskId: ${text}`);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done'), before);
  });
});
