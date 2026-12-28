/**
 * TN boundary certification — real-service B cells (v2.1 §14–§15).
 *
 * Production chain: default task-runner emitProgress (createTaskProgressPublisher)
 * → Redis sse:{companyId} → startTaskProgressSignalBridge defaults (realDeliver)
 * → real registry controller/session → Session.queueSignal → PostgresStore
 * → independently constructed PostgresStore reader.
 */
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Redis } from 'ioredis';
import {
  TASK_PROGRESS_DRAIN_TIMEOUT_MS,
  assertBoundaryPrerequisites,
  bridgeCurrentHandle,
  bridgeLog,
  bridgeReset,
  bridgeStart,
  bridgeStop,
  buildFixture,
  capability,
  countNotices,
  HELD_MARKER,
  isFixedCapable,
  loadPublisher,
  invokeDefaultPoller,
  progressEvent,
  publishProgress,
  deliveryAccount,
  assertC1ModelOnlyOverride,
  recordVerdict,
  persistVerdicts,
  startRedisObserver,
  stopRedisObserver,
  redisObserverAccounting,
  redisTerminalEvents,
  claimOutcomeLog,
  redisTerminalLog,
  runHeldUser,
  tnFreshText,
  tnFreshMessages,
  countNoticeMessages,
  tnSetQueueHold,
  tnQueueHoldActive,
  sessionIdentityOf,
  assertThreadsUsable,
  tnSignalRecords,
  tnSetModelScript,
  tnTeardown,
  waitFor,
  tnTrace,
  withAckGate,
  withPsubscribeFailure,
} from './task-notification-boundary-harness';
import * as taskProgressBridge from './task-progress-bridge';
import { chatItemsFromStoredMessages, type StoredThreadMessage } from '@/lib/agui/client/thread-history';
// Source import (not the package subpath): TN cells must certify the CURRENT seam, not a stale
// built dist — same reason the harness createRequires packages/mastra.
import {
  setChatTaskProgressPublisher,
  publishChatTaskProgress,
  type ChatTaskProgressPublishEvent,
} from '../../../../packages/mastra/src/concierge-signal';

const {
  startTaskProgressSignalBridge,
  __resetTaskProgressSignalBridgeForTests,
  redisClaimClient,
  TaskProgressBridgeStopError,
  createOwnedRedisClaimClient,
} = taskProgressBridge;

const INCOMPAT = 'MISSING_EVIDENCE/HARNESS_INCOMPATIBLE';

after(async () => {
  await tnTeardown();
});


async function skipIfIncompatible(t: { name: string }, name: string): Promise<boolean> {
  if (isFixedCapable()) return false;
  recordVerdict(name, INCOMPAT, capability.reason.join('; '));
  t; // keep signature
  return true;
}

async function assertC4Pin(f: { readPin: () => Promise<string | null>; pinBefore: string | null }, expected?: string | null) {
  const want = expected !== undefined ? expected : f.pinBefore;
  assert.equal(await f.readPin(), want, want === f.pinBefore ? 'C4 pin unchanged' : 'C4 pin after delivery');
}

test('TN-PROVENANCE-PREFLIGHT', { timeout: 30_000 }, async () => {
  await assertBoundaryPrerequisites();
  recordVerdict(
    'TN-PROVENANCE-PREFLIGHT',
    isFixedCapable() ? 'GREEN' : INCOMPAT,
    capability.reason.join('; ') || 'all protocol capabilities present',
  );
});

test('TN-DEFAULT-PATH', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-DEFAULT-PATH')) return;
  await loadPublisher();
  await startRedisObserver();
  await bridgeReset();
  await bridgeStart();
  const f = await buildFixture({ seedPin: 't2' });
  try {
    await assertThreadsUsable([f.t2, f.t3, f.t9]);
    const { registerChatModelOverride } = await import('@tourbillon/mastra/chat');
    await assertC1ModelOnlyOverride(
      f.controllerA,
      f.recordA as { id: string; companyId: string },
      () => {
        registerChatModelOverride({ companyId: f.companyId, agentId: f.agentId }, { resolveModel: () => f.models.a.mock as never });
      },
      { threadId: f.t2 },
    );
    assert.equal(tnQueueHoldActive(), false, 'DEFAULT-PATH is pristine model-only: no TN-DRAIN-TIMEOUT queueSignal hold');
    const chat = await import('@/lib/chat');
    const { chatSessionId } = await import('@/lib/chat/session-id');
    const resourceA = chat.chatResourceId(f.companyId);
    const resourceB = chat.chatResourceId(f.companyIdB);
    assert.notEqual(resourceA, resourceB, 'distinct resource identities');
    assert.notEqual(f.controllerA.id, f.controllerB.id, 'distinct controller identities');
    assert.notEqual(
      chat.chatControllerId(f.agentId),
      chat.chatControllerId(f.agentIdB),
      'distinct controller cache keys',
    );
    const sessionA = sessionIdentityOf(f.userSession);
    const rawSessionB = await chat.getChatSession(f.controllerB as never, f.recordB as never, { threadId: f.t1b });
    const sessionB = sessionIdentityOf(rawSessionB);
    assert.notEqual(sessionA.sessionId, sessionB.sessionId, 'distinct session identities (ids, not thread ids)');
    assert.notEqual(sessionA.resourceId, sessionB.resourceId, 'distinct session resource ids');
    assert.equal(sessionA.sessionId, chatSessionId(resourceA), 'A session id follows production formula');
    assert.equal(sessionB.sessionId, chatSessionId(resourceB), 'B session id follows production formula');
    const poll = await invokeDefaultPoller(progressEvent(f));
    assert.ok((poll.started ?? 0) >= 1, 'default poller claimed and started a run');
    await waitFor('T1 notice', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done') >= 1);
    await waitFor('poller Redis copies', async () => redisTerminalEvents(f.taskId).length >= 2);
    const acct = deliveryAccount(f.taskId, f.models.a);
    const stages = acct.redisCopies.map((row) => {
      const p = row.payload as { stage?: string };
      return typeof p === 'object' && p && p.stage ? p.stage : JSON.stringify(row.payload);
    });
    assert.ok(stages.includes('started'), `Redis observer saw started: ${stages.join(',')}`);
    assert.ok(stages.includes('done'), `Redis observer saw done: ${stages.join(',')}`);
    assert.equal(acct.redisCopies.length, 2, 'exact Redis copies (started+done) from default poller');
    assert.ok(acct.claims.some((c) => c.outcome === true && String(c.detail ?? '').startsWith('poller:')), 'poller claim won');
    assert.ok(acct.claims.some((c) => c.outcome === true && !String(c.detail ?? '').startsWith('poller:')), 'bridge claim won');
    assert.ok(acct.queues.length >= 1, 'queueSignal entries recorded');
    assert.equal(acct.modelUser, 0, 'DEFAULT-PATH: no user-identity run');
    const t1 = await tnFreshMessages(f.t1);
    const t2 = await tnFreshMessages(f.t2);
    assert.equal(countNoticeMessages(t1, f.taskId, 'done'), 1);
    assert.equal(countNoticeMessages(t2, f.taskId), 0);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t9), f.taskId), 0, 'nothing on usable T9');
    assert.equal(f.controllerA.id !== f.controllerB.id, true, 'distinct real controller identities');
    assert.equal(tnQueueHoldActive(), false, 'DEFAULT-PATH still has no drain-timeout queue hold after delivery');
    await assertC4Pin(f);
    recordVerdict('TN-DEFAULT-PATH', 'GREEN');
  } finally {
    await f.cleanup();
  }
});

async function idleCell(name: string, stage: string, status: string) {
  await bridgeReset();
  await bridgeStart();
  const f = await buildFixture({ seedPin: 't2' });
  try {
    await assertThreadsUsable([f.t2, f.t3, f.t9]);
    await publishProgress(progressEvent(f, {
      stage,
      status,
      ...(stage === 'waiting_on_user' ? { detail: 'ask: confirm the vendor' } : {}),
    }));
    await waitFor(`${name} T1`, async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, stage) >= 1);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, stage), 1, 'exactly one terminal notice on T1');
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t2), f.taskId), 0, 'nothing on pin T2');
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t9), f.taskId), 0, 'nothing on usable T9');
    await assertC4Pin(f);
    assert.equal(f.userSession.thread.getId(), f.t2, 'user session stayed on T2');
    const sigs = tnSignalRecords({ taskId: f.taskId, tagName: 'task-progress' });
    assert.equal(sigs.length, 1);
    assert.equal(sigs[0]!.threadId, f.t1);
    recordVerdict(name, 'GREEN');
    return f;
  } catch (err) {
    recordVerdict(name, 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    await f.cleanup();
  }
}

test('TN-IDLE-DONE', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-IDLE-DONE')) return;
  await idleCell('TN-IDLE-DONE', 'done', 'succeeded');
});

test('TN-IDLE-FAIL', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-IDLE-FAIL')) return;
  await idleCell('TN-IDLE-FAIL', 'failed', 'failed');
});

test('TN-IDLE-ASK', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-IDLE-ASK')) return;
  await idleCell('TN-IDLE-ASK', 'waiting_on_user', 'succeeded');
});

test('TN-NO-FALSE-RUN', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-NO-FALSE-RUN')) return;
  await bridgeReset();
  await bridgeStart();
  const f = await buildFixture({ seedPin: 't2' });
  try {
    await assertThreadsUsable([f.t2, f.t3, f.t9]);
    const event = progressEvent(f, { stage: 'done', status: 'succeeded' });
    await publishProgress(event);
    await waitFor('TN-NO-FALSE-RUN T1', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done') >= 1);
    const acct = deliveryAccount(f.taskId, f.models.a);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done'), 1, 'exactly one terminal notice');
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t2), f.taskId), 0, 'nothing on pin T2');
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t9), f.taskId), 0, 'nothing on usable T9');
    assert.equal(tnSignalRecords({ taskId: f.taskId, tagName: 'task-progress' }).length, 1, 'exactly one queueSignal');
    assert.equal(acct.modelUser, 0, 'no extra user/notification run');
    await assertC4Pin(f);
    recordVerdict('TN-NO-FALSE-RUN', 'GREEN');
  } catch (err) {
    recordVerdict('TN-NO-FALSE-RUN', 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    await f.cleanup();
  }
});

test('TN-BUSY-UNRELATED-PIN', { timeout: 120_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-BUSY-UNRELATED-PIN')) return;
  await bridgeReset();
  await bridgeStart();
  const f = await buildFixture({ seedPin: 't2', holdUser: true });
  let held: Promise<unknown> | undefined;
  try {
    held = (await runHeldUser(f)).pending;
    tnTrace("unrelated:runHeldUser-returned");
    const runId = f.userSession.getCurrentRunId();
    tnTrace("unrelated:got-runId", { runId });
    tnTrace('unrelated:after-hold', { runId, userThread: f.userSession.thread.getId(), pin: f.pinBefore });
    assert.ok(runId, 'B-HOLD: T2 run id non-null');
    await assertThreadsUsable([f.t2, f.t3, f.t9]);
    tnTrace('unrelated:before-publish');
    await publishProgress(progressEvent(f));
    tnTrace('unrelated:after-publish', { signals: tnSignalRecords({ taskId: f.taskId }).length, calls: f.models.a.callLog.length });
    await waitFor('T1 while T2 held', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done') >= 1, 25_000);
    tnTrace('unrelated:after-T1-wait', { runIdNow: f.userSession.getCurrentRunId() });
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done'), 1);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t2), f.taskId), 0);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t9), f.taskId), 0, 'nothing on usable T9');
    assert.equal(f.userSession.getCurrentRunId(), runId, 'held T2 run not cancelled/rebound');
    assert.equal(f.userSession.thread.getId(), f.t2);
    await assertC4Pin(f);
    tnTrace('unrelated:before-release');
    f.models.a.releaseChunks();
    tnTrace('unrelated:after-release, awaiting held send');
    await held;
    tnTrace('unrelated:held-send-settled');
    const t2msgs = await tnFreshMessages(f.t2);
    assert.ok(t2msgs.some((m) => m.includes(HELD_MARKER)), 'T2 own output persisted after release');
    assert.equal(countNoticeMessages(t2msgs, f.taskId), 0);
    recordVerdict('TN-BUSY-UNRELATED-PIN', 'GREEN');
  } catch (err) {
    f.models.a.releaseChunks();
    recordVerdict('TN-BUSY-UNRELATED-PIN', 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    f.models.a.releaseChunks();
    await held?.catch(() => {});
    await f.cleanup();
  }
});

test('TN-BUSY-ORIGIN-HELD', { timeout: 120_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-BUSY-ORIGIN-HELD')) return;
  await bridgeReset();
  await bridgeStart();
  const f = await buildFixture({ seedPin: 't2', holdUser: true });
  let held: Promise<unknown> | undefined;
  try {
    f.userSession.thread.switch({ threadId: f.t1 });
    held = f.userSession.sendMessage({ content: 'TN-HOLD-USER origin busy' });
    await waitFor('origin hold entered', async () => f.models.a.callLog.some((c) => c.identity === 'user'), 15_000);
    await waitFor('origin run id', async () => !!f.userSession.getCurrentRunId(), 15_000);
    const early = await tnFreshMessages(f.t1);
    assert.equal(countNoticeMessages(early, f.taskId), 0, 'B-NO-EARLY before publish');
    await assertThreadsUsable([f.t2, f.t3, f.t9]);
    await publishProgress(progressEvent(f));
    await waitFor('queue entered while origin held', async () => tnSignalRecords({ taskId: f.taskId }).length >= 1, 15_000);
    assert.ok(redisTerminalEvents(f.taskId).length >= 1, 'Redis terminal observed during hold');
    assert.equal(f.models.a.callLog.filter((c) => c.notice).length, 0, 'zero terminal-model-entry during hold');
    const heldAcct = deliveryAccount(f.taskId, f.models.a);
    assert.ok(heldAcct.claims.some((c) => c.outcome === true), 'claim recorded during hold');
    assert.equal(heldAcct.queues.length, 1, 'exactly one queueSignal while origin held');
    assert.equal(heldAcct.modelNotice, 0, 'zero terminal-model-entry during hold (accounted)');
    const mid = await tnFreshMessages(f.t1);
    assert.equal(countNoticeMessages(mid, f.taskId), 0, 'B-NO-EARLY: no persist while origin held');
    f.models.a.releaseChunks();
    await held;
    await waitFor('T1 after origin release', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done') >= 1);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done'), 1);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t2), f.taskId), 0);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t9), f.taskId), 0, 'nothing on usable T9');
    const after = deliveryAccount(f.taskId, f.models.a);
    assert.equal(after.queues.length, 1, 'no extra queueSignal after release');
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done'), 1);
    await assertC4Pin(f);
    recordVerdict('TN-BUSY-ORIGIN-HELD', 'GREEN');
  } catch (err) {
    f.models.a.releaseChunks();
    recordVerdict('TN-BUSY-ORIGIN-HELD', 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    f.models.a.releaseChunks();
    await held?.catch(() => {});
    await f.cleanup();
  }
});

test('TN-CONCURRENT-THREAD-SWITCH', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-CONCURRENT-THREAD-SWITCH')) return;
  await bridgeReset();
  await bridgeStart();
  const f = await buildFixture({ seedPin: 't2' });
  try {
    assert.equal(f.pinBefore, f.t2, 'pin started on T2');
    await assertThreadsUsable([f.t2, f.t3, f.t9]);
    const pub = publishProgress(progressEvent(f));
    await waitFor('delivery interval before switch', async () => redisTerminalEvents(f.taskId).length >= 1);
    assert.ok(redisTerminalEvents(f.taskId).length >= 1, 'Redis observer established the delivery interval (no sleep)');
    f.userSession.thread.switch({ threadId: f.t3 });
    await f.pool.query(
      `insert into assistant_active_threads (company_id, agent_id, thread_id, updated_at)
       values ($1,$2,$3, now())
       on conflict (company_id, agent_id) do update set thread_id = excluded.thread_id, updated_at = now()`,
      [f.companyId, f.agentId, f.t3],
    );
    await pub;
    await waitFor('T1 after user switch', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done') >= 1);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done'), 1);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t2), f.taskId), 0);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t3), f.taskId), 0);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t9), f.taskId), 0, 'nothing on usable T9');
    assert.equal(f.userSession.thread.getId(), f.t3, 'newest user choice T3 remains');
    await assertC4Pin(f, f.t3);
    recordVerdict('TN-CONCURRENT-THREAD-SWITCH', 'GREEN');
  } catch (err) {
    recordVerdict('TN-CONCURRENT-THREAD-SWITCH', 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    await f.cleanup();
  }
});

test('TN-CONCURRENT-ORIGIN-NOTICES', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-CONCURRENT-ORIGIN-NOTICES')) return;
  await bridgeReset();
  await bridgeStart();
  const f = await buildFixture({ seedPin: 't2', secondOriginNotice: true });
  try {
    assert.notEqual(f.t1, f.tOrigin2, 'second origin is a distinct thread, not T1');
    assert.notEqual(f.taskId, f.taskId2, 'second task is distinct');
    await assertThreadsUsable([f.t1, f.tOrigin2, f.t2, f.t3, f.t9]);
    await Promise.all([
      publishProgress(progressEvent(f, { runId: 'run-a' })),
      publishProgress(progressEvent({ ...f, taskId: f.taskId2 }, { runId: 'run-b' })),
    ]);
    await waitFor('both origin notices', async () => {
      return (
        countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done') >= 1 &&
        countNoticeMessages(await tnFreshMessages(f.tOrigin2), f.taskId2, 'done') >= 1
      );
    });
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done'), 1);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.tOrigin2), f.taskId2, 'done'), 1, 'second origin is a distinct thread');
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1), f.taskId2), 0);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.tOrigin2), f.taskId), 0);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t2), f.taskId), 0);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t2), f.taskId2), 0);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t3), f.taskId), 0);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t3), f.taskId2), 0);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t9), f.taskId), 0, 'nothing on usable T9 for task 1');
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t9), f.taskId2), 0, 'nothing on usable T9 for task 2');
    await assertC4Pin(f);
    recordVerdict('TN-CONCURRENT-ORIGIN-NOTICES', 'GREEN');
  } catch (err) {
    recordVerdict('TN-CONCURRENT-ORIGIN-NOTICES', 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    await f.cleanup();
  }
});

test('TN-CONCURRENT-AGENT-COMPANY', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-CONCURRENT-AGENT-COMPANY')) return;
  await bridgeReset();
  await bridgeStart();
  const f = await buildFixture({ seedPin: 't2', secondCompany: true });
  try {
    assert.notEqual(f.controllerA.id, f.controllerB.id, 'C-SHARED-IDENTITY: distinct controller ids');
    await assertThreadsUsable([f.t1, f.t1b, f.t2, f.t9]);
    const chatIds = await import('@/lib/chat');
    assert.notEqual(chatIds.chatControllerId(f.agentId), chatIds.chatControllerId(f.agentIdB), 'distinct controller cache keys');
    const sessA = sessionIdentityOf(f.userSession);
    const sessB = sessionIdentityOf(await chatIds.getChatSession(f.controllerB as never, f.recordB as never, { threadId: f.t1b }));
    assert.notEqual(sessA.resourceId, sessB.resourceId, 'distinct session resource ids (cross-company)');
    assert.notEqual(sessA.sessionId, sessB.sessionId, 'distinct session ids (cross-company)');
    await Promise.all([
      publishProgress(progressEvent(f, { runId: 'run-a' })),
      publishProgress(
        progressEvent(
          { companyId: f.companyIdB, agentId: f.agentIdB, taskId: f.taskIdB },
          { runId: 'run-b' },
        ),
      ),
    ]);
    await waitFor('A notice', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done') >= 1);
    await waitFor('B notice', async () => countNoticeMessages(await tnFreshMessages(f.t1b), f.taskIdB, 'done') >= 1);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done'), 1, 'exact one notice for A');
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1b), f.taskIdB, 'done'), 1, 'exact one notice for B');
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1), f.taskIdB), 0, 'no cross-company leak onto A');
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1b), f.taskId), 0, 'no cross-company leak onto B');
    assert.notEqual(f.controllerA.id, f.controllerB.id);
    await assertC4Pin(f);
    recordVerdict('TN-CONCURRENT-AGENT-COMPANY', 'GREEN');
  } catch (err) {
    recordVerdict('TN-CONCURRENT-AGENT-COMPANY', 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    await f.cleanup();
  }
});

test('TN-ONCE-DUP', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-ONCE-DUP')) return;
  await bridgeReset();
  await bridgeStart();
  const f = await buildFixture({ seedPin: 't2' });
  try {
    await assertThreadsUsable([f.t2, f.t3, f.t9]);
    const event = progressEvent(f, { runId: 'run-dup' });
    await publishProgress(event);
    await waitFor('first notice', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done') >= 1);
    await waitFor('first Redis copy', async () => redisTerminalEvents(f.taskId).length >= 1);
    const first = deliveryAccount(f.taskId, f.models.a);
    assert.equal(first.redisCopies.length, 1, 'exact first Redis copy');
    const noticeCallsAfterFirst = first.modelNotice;
    await publishProgress(event);
    await waitFor('second Redis copy', async () => redisTerminalEvents(f.taskId).length >= 2);
    await waitFor('duplicate claim lost', async () =>
      claimOutcomeLog.some((c) => (JSON.stringify(c).includes(f.taskId) || JSON.stringify(c).includes('run-dup')) && c.outcome === false),
    );
    const acct = deliveryAccount(f.taskId, f.models.a);
    const claims = acct.claims.filter((c) => JSON.stringify(c).includes(f.taskId) || JSON.stringify(c).includes('run-dup'));
    assert.equal(acct.redisCopies.length, 2, 'exact two Redis copies (first + duplicate publish)');
    assert.ok(claims.some((c) => c.outcome === true), 'first claim won');
    assert.ok(claims.some((c) => c.outcome === false), 'second claim lost (duplicate)');
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done'), 1);
    assert.equal(tnSignalRecords({ taskId: f.taskId, tagName: 'task-progress' }).length, 1);
    assert.equal(acct.modelNotice, noticeCallsAfterFirst, 'no extra model/run after duplicate publish');
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t2), f.taskId), 0, 'nothing on pin T2');
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t9), f.taskId), 0, 'nothing on usable T9');
    await assertC4Pin(f);
    recordVerdict('TN-ONCE-DUP', 'GREEN');
  } catch (err) {
    recordVerdict('TN-ONCE-DUP', 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    await f.cleanup();
  }
});

test('TN-WRONG-THREAD-LIVE', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-WRONG-THREAD-LIVE')) return;
  await bridgeReset();
  await bridgeStart();
  const f = await buildFixture({ seedPin: 't9' });
  try {
    assert.equal(f.pinBefore, f.t9, 'pin started on usable T9');
    await assertThreadsUsable([f.t1, f.t2, f.t9]);
    await publishProgress(progressEvent(f));
    await waitFor('origin notice', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done') >= 1);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done'), 1);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t9), f.taskId), 0);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t2), f.taskId), 0, 'nothing on usable T2');
    await assertC4Pin(f, f.t9);
    recordVerdict('TN-WRONG-THREAD-LIVE', 'GREEN');
  } catch (err) {
    recordVerdict('TN-WRONG-THREAD-LIVE', 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    await f.cleanup();
  }
});

test('TN-ORIGIN-MISSING-TASK', { timeout: 45_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-ORIGIN-MISSING-TASK')) return;
  await bridgeReset();
  await bridgeStart();
  const f = await buildFixture({ missingTask: true, seedPin: 't2' });
  try {
    await publishProgress(progressEvent(f, { chatTaskId: 'tn-does-not-exist' }));
    await waitFor('skip log', async () => bridgeLog.some((l) => JSON.stringify(l).includes('task-not-found')), 8_000);
    assert.equal(tnSignalRecords({ taskId: 'tn-does-not-exist' }).length, 0);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t2), 'tn-does-not-exist'), 0);
    recordVerdict('TN-ORIGIN-MISSING-TASK', 'GREEN');
  } catch (err) {
    recordVerdict('TN-ORIGIN-MISSING-TASK', 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    await f.cleanup();
  }
});

test('TN-ORIGIN-MISSING-SOURCE', { timeout: 45_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-ORIGIN-MISSING-SOURCE')) return;
  await bridgeReset();
  await bridgeStart();
  const f = await buildFixture({ nullOrigin: true, seedPin: 't2' });
  try {
    await publishProgress(progressEvent(f));
    await waitFor('missing-origin log', async () => bridgeLog.some((l) => JSON.stringify(l).includes('missing-origin')), 8_000);
    assert.equal(tnSignalRecords({ taskId: f.taskId }).length, 0);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t2), f.taskId), 0);
    recordVerdict('TN-ORIGIN-MISSING-SOURCE', 'GREEN');
  } catch (err) {
    recordVerdict('TN-ORIGIN-MISSING-SOURCE', 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    await f.cleanup();
  }
});

test('TN-ORIGIN-LOOKUP-COMPANY-SCOPE', { timeout: 60_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-ORIGIN-LOOKUP-COMPANY-SCOPE')) return;
  await bridgeReset();
  await bridgeStart();
  const f = await buildFixture({ extraTaskOnB: true, seedPin: 't2' });
  try {
    await publishProgress(
      progressEvent(f, {
        chatTaskId: f.taskIdB,
        companyId: f.companyId,
        agentId: f.agentId,
      }),
    );
    await waitFor('cross-scope skip', async () => bridgeLog.some((l) => JSON.stringify(l).includes('task-not-found')), 8_000);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1b), f.taskIdB), 0, 'foreign origin not written');
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1), f.taskIdB), 0);
    recordVerdict('TN-ORIGIN-LOOKUP-COMPANY-SCOPE', 'GREEN');
  } catch (err) {
    recordVerdict('TN-ORIGIN-LOOKUP-COMPANY-SCOPE', 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    await f.cleanup();
  }
});

test('TN-MODEL-OVERRIDE-ISOLATION', { timeout: 60_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-MODEL-OVERRIDE-ISOLATION')) return;
  const f = await buildFixture();
  try {
    const chat = await import('@/lib/chat');
    const { db, agents } = await import('@tourbillon/db');
    const byRows = await db.select().from(agents);
    const by = byRows.find((r) => r.id === f.bystanderAgentId);
    assert.ok(by, 'bystander agent row');
    const controller = await chat.getOrCreateChatController(by as never);
    const session = await chat.getChatSession(controller, by as never, { threadId: `tn-by-${Date.now()}` });
    await session.sendMessage({ content: 'TN-BYSTANDER hello' });
    await waitFor('bystander model', async () => f.models.bystander.callLog.length >= 1, 15_000);
    assert.equal(f.models.a.callLog.length, 0, 'fixture A model unused by bystander');
    const { registerChatModelOverride } = await import('@tourbillon/mastra/chat');
    await assertC1ModelOnlyOverride(
      f.controllerA,
      f.recordA as { id: string; companyId: string },
      () => {
        registerChatModelOverride({ companyId: f.companyId, agentId: f.agentId }, { resolveModel: () => f.models.a.mock as never });
      },
      { threadId: f.t2 },
    );
    recordVerdict('TN-MODEL-OVERRIDE-ISOLATION', 'GREEN');
  } catch (err) {
    recordVerdict('TN-MODEL-OVERRIDE-ISOLATION', 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    await f.cleanup();
  }
});

test('TN-SUBSCRIBE-ACK', { timeout: 30_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-SUBSCRIBE-ACK')) return;
  await bridgeReset();
  await bridgeStart();
  const handle = bridgeCurrentHandle();
  assert.ok(handle);
  await handle!.ready;
  recordVerdict('TN-SUBSCRIBE-ACK', 'GREEN');
});

test('TN-STOP-BEFORE-ACK', { timeout: 20_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-STOP-BEFORE-ACK')) return;
  await bridgeReset();
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const handle = await withAckGate(
    async () => startTaskProgressSignalBridge({ log: { warn: () => {} }, drainTimeoutMs: 800 }),
    gate,
  );
  const t0 = Date.now();
  const report = await handle.stop();
  const took = Date.now() - t0;
  release();
  assert.ok(took < 5_000, `stop-before-ACK settled in ${took}ms`);
  assert.equal((report as { timedOut?: boolean }).timedOut, false);
  await __resetTaskProgressSignalBridgeForTests();
  recordVerdict('TN-STOP-BEFORE-ACK', 'GREEN');
});

test('TN-STOP-ACK-FAILURE', { timeout: 20_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-STOP-ACK-FAILURE')) return;
  await bridgeReset();
  const handle = await withPsubscribeFailure(
    () => startTaskProgressSignalBridge({ log: { warn: () => {} }, drainTimeoutMs: 800 }),
    'injected ACK failure',
  );
  const t0 = Date.now();
  const stopping = handle.stop();
  await assert.rejects(() => handle.ready, /injected ACK failure/);
  const report = await stopping;
  const took = Date.now() - t0;
  assert.ok(took < 5_000, `stop-on-ACK-failure settled in ${took}ms`);
  assert.equal(report.timedOut, false, 'ACK failure stop is not a drain timeout');
  await __resetTaskProgressSignalBridgeForTests();
  recordVerdict('TN-STOP-ACK-FAILURE', 'GREEN');
});

test('TN-STOP-BORROWED-CLIENTS', { timeout: 20_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-STOP-BORROWED-CLIENTS')) return;
  await bridgeReset();
  const client = new Redis(process.env.REDIS_URL as string, { maxRetriesPerRequest: 2 });
  client.on('error', (err: unknown) => tnTrace('probe-subscriber:error', { err: String(err) }));
  let quitCalled = false;
  const borrowed = {
    claim: async (key: string, ttl: number) => {
      const result = await client.set(key, '1', 'EX', ttl, 'NX');
      return result === 'OK';
    },
    quit: async () => {
      quitCalled = true;
    },
    ping: () => client.ping(),
  };
  await bridgeStart({ claimClient: borrowed });
  const report = (await bridgeStop()) as { closedOwnedClients?: string[] };
  assert.equal(quitCalled, false, 'borrowed claim client was never quit');
  assert.equal((report.closedOwnedClients ?? []).includes('claim'), false);
  assert.equal(await borrowed.ping(), 'PONG', 'the same borrowed client still answers PING');
  await client.quit();
  recordVerdict('TN-STOP-BORROWED-CLIENTS', 'GREEN');
});

test('TN-STOP-IDEMPOTENT', { timeout: 20_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-STOP-IDEMPOTENT')) return;
  await bridgeReset();
  const handle = startTaskProgressSignalBridge({ log: { warn: () => {} } });
  await handle.ready;
  const a = await handle.stop();
  const b = await handle.stop();
  assert.deepEqual(a, b);
  await __resetTaskProgressSignalBridgeForTests();
  recordVerdict('TN-STOP-IDEMPOTENT', 'GREEN');
});

test('TN-DRAIN-TIMEOUT', { timeout: 30_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-DRAIN-TIMEOUT')) return;
  // Control instrumentation only: tnSetQueueHold delays Session.queueSignal so
  // stop() can observe an admitted-but-unsettled delivery. This is NOT the
  // product default path. The pristine model-only default path is TN-DEFAULT-PATH,
  // which asserts tnQueueHoldActive() === false before and after delivery.
  await bridgeReset();
  await bridgeStart({ drainTimeoutMs: 800 });
  const f = await buildFixture({ seedPin: 't2' });
  try {
    assert.equal(tnQueueHoldActive(), false, 'hold is off until this control injects it');
    const hold = new Promise<void>(() => {});
    tnSetQueueHold(hold);
    assert.equal(tnQueueHoldActive(), true, 'TN-DRAIN-TIMEOUT injected queueSignal hold');
    await publishProgress(progressEvent(f));
    await waitFor('admitted', async () => tnSignalRecords({ taskId: f.taskId }).length >= 1, 8_000);
    const t0 = Date.now();
    let error: Error | null = null;
    try {
      await bridgeStop();
    } catch (err) {
      error = err instanceof Error ? err : new Error(String(err));
    }
    const took = Date.now() - t0;
    tnSetQueueHold(null);
    assert.ok(error, 'timeout must reject, never pass');
    assert.ok(error instanceof TaskProgressBridgeStopError, 'stop rejects with TaskProgressBridgeStopError');
    assert.match(error.message, /did not settle|drain|pending/i);
    const report = error.report;
    assert.ok(report, 'stop rejection carries error.report (GREEN only after these fields)');
    assert.ok((report.admitted ?? 0) >= 1, 'report.admitted');
    assert.ok(typeof report.completed === 'number', 'report.completed');
    assert.ok(typeof report.pending === 'number', 'report.pending');
    assert.ok(report.unsettled !== undefined, 'report.unsettled');
    assert.equal(report.timedOut, true);
    assert.ok(took < 6_000, `bounded drain ${took}ms`);
    recordVerdict('TN-DRAIN-TIMEOUT', 'GREEN');
  } catch (err) {
    tnSetQueueHold(null);
    recordVerdict('TN-DRAIN-TIMEOUT', 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    tnSetQueueHold(null);
    await f.cleanup();
    await bridgeReset();
  }
});

test('TN-RESTART-FRESH-CLIENTS', { timeout: 60_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-RESTART-FRESH-CLIENTS')) return;
  await bridgeReset();
  await bridgeStart();
  await bridgeStop();
  await bridgeStart();
  const f = await buildFixture({ seedPin: 't2' });
  try {
    await assertThreadsUsable([f.t2, f.t9]);
    await publishProgress(progressEvent(f));
    await waitFor('notice after restart', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done') >= 1);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t2), f.taskId), 0);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t9), f.taskId), 0);
    await assertC4Pin(f);
    recordVerdict('TN-RESTART-FRESH-CLIENTS', 'GREEN');
  } catch (err) {
    recordVerdict('TN-RESTART-FRESH-CLIENTS', 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    await f.cleanup();
  }
});


test('TN-CONCURRENT-SAME-COMPANY-AGENTS', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-CONCURRENT-SAME-COMPANY-AGENTS')) return;
  await bridgeReset();
  await bridgeStart();
  let f: Awaited<ReturnType<typeof buildFixture>> | undefined;
  try {
    f = await buildFixture({ seedPin: 't2', secondAgentSameCompany: true });
    assert.ok(f.controllerC, 'same-company agent C controller');
    assert.notEqual(f.controllerA.id, f.controllerC!.id, 'distinct controllers for two agents in one company');
    const chatSame = await import('@/lib/chat');
    assert.notEqual(chatSame.chatControllerId(f.agentId), chatSame.chatControllerId(f.agentIdC), 'distinct controller cache keys');
    const sameA = sessionIdentityOf(f.userSession);
    const sameC = sessionIdentityOf(await chatSame.getChatSession(f.controllerC as never, f.recordC as never, { threadId: f.t1c }));
    assert.equal(sameA.resourceId, sameC.resourceId, 'same-company agents share resource id');
    const ownerA = sameA.ownerId || String(f.controllerA.id);
    const ownerC = sameC.ownerId || String(f.controllerC!.id);
    assert.notEqual(ownerA, ownerC, 'distinct session hosts (same company)');
    await assertThreadsUsable([f.t1, f.t1c, f.t2, f.t9]);
    await publishProgress(progressEvent(f, { runId: 'run-a' }));
    await publishProgress(progressEvent({ companyId: f.companyId, agentId: f.agentIdC, taskId: f.taskIdC }, { runId: 'run-c' }));
    await waitFor('A own notice', async () => countNoticeMessages(await tnFreshMessages(f!.t1), f!.taskId, 'done') >= 1);
    await waitFor('C own notice', async () => countNoticeMessages(await tnFreshMessages(f!.t1c), f!.taskIdC, 'done') >= 1);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done'), 1, 'exact one notice for A');
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1c), f.taskIdC, 'done'), 1, 'exact one notice for C');
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1), f.taskIdC), 0, 'no same-company cross-agent leak onto A');
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1c), f.taskId), 0, 'no same-company cross-agent leak onto C');
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t9), f.taskId), 0, 'nothing on usable T9 for A');
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t9), f.taskIdC), 0, 'nothing on usable T9 for C');
    await assertC4Pin(f);
    recordVerdict('TN-CONCURRENT-SAME-COMPANY-AGENTS', 'GREEN');
  } catch (err) {
    recordVerdict('TN-CONCURRENT-SAME-COMPANY-AGENTS', 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    await f?.cleanup();
  }
});

test('TN-START-CONCURRENT', { timeout: 30_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-START-CONCURRENT')) return;
  await bridgeReset();
  await stopRedisObserver();
  const admin = new Redis(process.env.REDIS_URL as string, { maxRetriesPerRequest: 1 });
  admin.on('error', (err: unknown) => tnTrace('probe-admin:error', { err: String(err) }));
  const clientCount = async () =>
    String(await admin.call('CLIENT', 'LIST'))
      .split('\n')
      .filter((line) => line.trim().length > 0).length;
  try {
    const baseline = await clientCount();
    const first = startTaskProgressSignalBridge({ log: { warn: () => {} } });
    const second = startTaskProgressSignalBridge({ log: { warn: () => {} } });
    assert.equal(first, second, 'concurrent starts share one handle (exactly one subscription)');
    await first.ready;
    await second.ready;
    const mid = await clientCount();
    assert.ok(mid > baseline, 'the single subscription opened owned clients');
    assert.ok(mid - baseline <= 3, `exactly one subscription worth of clients (delta=${mid - baseline})`);
    const report = await first.stop();
    const again = await second.stop();
    assert.deepEqual(again, report, 'second stop is the same idempotent report');
    const after = await clientCount();
    assert.ok(after <= baseline, `the single owned subscription was released (after=${after} baseline=${baseline})`);
    recordVerdict('TN-START-CONCURRENT', 'GREEN');
  } catch (err) {
    recordVerdict('TN-START-CONCURRENT', 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    await admin.quit();
    await __resetTaskProgressSignalBridgeForTests();
  }
});

test('TN-CLAIM-FAIL-OPEN', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-CLAIM-FAIL-OPEN')) return;
  await bridgeReset();
  await bridgeStart({
    claimClient: redisClaimClient({
      set: async () => {
        throw new Error('injected claim failure');
      },
    }),
  });
  const f = await buildFixture({ seedPin: 't2' });
  try {
    await assertThreadsUsable([f.t2, f.t9]);
    await publishProgress(progressEvent(f));
    await waitFor('fail-open still delivers', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done') >= 1);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done'), 1);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t2), f.taskId), 0);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t9), f.taskId), 0);
    await assertC4Pin(f);
    recordVerdict('TN-CLAIM-FAIL-OPEN', 'GREEN');
  } catch (err) {
    recordVerdict('TN-CLAIM-FAIL-OPEN', 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    await f.cleanup();
  }
});

test('TN-DRAIN-SUCCESS', { timeout: 60_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-DRAIN-SUCCESS')) return;
  await bridgeReset();
  await bridgeStart();
  const f = await buildFixture({ seedPin: 't2' });
  try {
    await assertThreadsUsable([f.t2, f.t9]);
    await publishProgress(progressEvent(f));
    await waitFor('notice before successful drain', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done') >= 1);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t2), f.taskId), 0);
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t9), f.taskId), 0);
    await assertC4Pin(f);
    const report = (await bridgeStop()) as { admitted?: number; completed?: number; timedOut?: boolean; pending?: number };
    assert.equal(report.timedOut, false);
    assert.ok((report.admitted ?? 0) >= 1);
    assert.ok((report.completed ?? 0) >= 1);
    recordVerdict('TN-DRAIN-SUCCESS', 'GREEN');
  } catch (err) {
    recordVerdict('TN-DRAIN-SUCCESS', 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    await f.cleanup();
    await bridgeReset();
  }
});

test('TN-SUBSCRIBE-DELAYED-ACK', { timeout: 20_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-SUBSCRIBE-DELAYED-ACK')) return;
  await bridgeReset();
  let release = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const handle = await withAckGate(
    async () => startTaskProgressSignalBridge({ log: { warn: () => {} } }),
    gate,
  );
  let ready = false;
  const readyWait = handle.ready.then(() => {
    ready = true;
  });
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(ready, false, 'ready must not resolve before ACK');
  release();
  await readyWait;
  assert.equal(ready, true);
  await handle.stop();
  await __resetTaskProgressSignalBridgeForTests();
  recordVerdict('TN-SUBSCRIBE-DELAYED-ACK', 'GREEN');
});


test('TN-START-FAIL-RETRY', { timeout: 30_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-START-FAIL-RETRY')) return;
  await bridgeReset();
  await stopRedisObserver();
  const admin = new Redis(process.env.REDIS_URL as string, { maxRetriesPerRequest: 1 });
  admin.on('error', (err: unknown) => tnTrace('probe-admin:error', { err: String(err) }));
  const clientCount = async () =>
    String(await admin.call('CLIENT', 'LIST'))
      .split('\n')
      .filter((line) => line.trim().length > 0).length;
  let claimQuit = 0;
  let createdClaims = 0;
  try {
    const baseline = await clientCount();
    const handle1 = await withPsubscribeFailure(
      () =>
        startTaskProgressSignalBridge({
          log: { warn: () => {} },
          createClaimClient: () => {
            createdClaims += 1;
            const inner = createOwnedRedisClaimClient();
            return {
              claim: (key: string, ttl: number) => inner.claim(key, ttl),
              quit: async () => {
                claimQuit += 1;
                await inner.quit();
              },
            };
          },
        }),
      'injected subscribe failure',
    );
    await assert.rejects(() => handle1.ready, /injected subscribe failure/);
    assert.equal(createdClaims, 1, 'failed start created one owned claim client');
    assert.equal(claimQuit, 1, 'product released the owned claim client before ready rejected');
    assert.ok(
      (await clientCount()) <= baseline,
      'product released every owned Redis client before retry (no test-finally cleanup)',
    );
    const handle2 = startTaskProgressSignalBridge({ log: { warn: () => {} } });
    assert.notEqual(handle2, handle1, 'retry is a fresh handle, not the failed singleton');
    await handle2.ready;
    await handle2.stop();
    recordVerdict('TN-START-FAIL-RETRY', 'GREEN');
  } catch (err) {
    recordVerdict('TN-START-FAIL-RETRY', 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    await admin.quit();
    await __resetTaskProgressSignalBridgeForTests();
  }
});

test('TN-CLEANUP-SECONDARY-OBSERVABLE', { timeout: 30_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-CLEANUP-SECONDARY-OBSERVABLE')) return;
  await bridgeReset();
  const f = await buildFixture({ seedPin: 't2' });
  try {
    const handle = startTaskProgressSignalBridge({
      log: { warn: () => {} },
      drainTimeoutMs: 800,
      createClaimClient: () => ({
        claim: async () => true,
        quit: async () => {
          throw new Error('injected claim quit failure');
        },
      }),
    });
    await handle.ready;
    assert.equal(tnQueueHoldActive(), false);
    const hold = new Promise<void>(() => {});
    tnSetQueueHold(hold);
    await publishProgress(progressEvent(f));
    await waitFor('admitted before secondary cleanup', async () => tnSignalRecords({ taskId: f.taskId }).length >= 1, 8_000);
    let error: Error | null = null;
    try {
      await handle.stop();
    } catch (err) {
      error = err instanceof Error ? err : new Error(String(err));
    }
    tnSetQueueHold(null);
    assert.ok(error instanceof TaskProgressBridgeStopError, 'primary drain-timeout assertion is retained');
    assert.equal(error.report.timedOut, true, 'primary failure is the drain timeout');
    assert.ok((error.report.admitted ?? 0) >= 1, 'primary report.admitted');
    assert.ok(
      error.report.unsettled.includes('claim'),
      `secondary cleanup failure remains observable (unsettled=${error.report.unsettled.join(',')})`,
    );
    recordVerdict('TN-CLEANUP-SECONDARY-OBSERVABLE', 'GREEN');
  } catch (err) {
    tnSetQueueHold(null);
    recordVerdict('TN-CLEANUP-SECONDARY-OBSERVABLE', 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    tnSetQueueHold(null);
    await f.cleanup();
    await __resetTaskProgressSignalBridgeForTests();
  }
});

test('TN-FAIL-CLEAN-INNER', { timeout: 5_000 }, () => {
  if (process.env.TN_FAIL_CLEAN === '1') {
    assert.equal(1, 2, 'deliberate failing control');
  }
});

test('TN-FAIL-CLEAN-CONTROL', { timeout: 90_000 }, () => {
  if (!isFixedCapable()) {
    recordVerdict('TN-FAIL-CLEAN-CONTROL', INCOMPAT, capability.reason.join('; '));
    return;
  }
  const child = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--test',
      '--test-name-pattern=^TN-FAIL-CLEAN-INNER$',
      fileURLToPath(new URL('./task-notification-fail-clean-child.test.ts', import.meta.url)),
    ],
    {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        NODE_PATH: process.env.NODE_PATH,
        NODE_ENV: process.env.NODE_ENV ?? 'test',
        DATABASE_URL: process.env.DATABASE_URL,
        REDIS_URL: process.env.REDIS_URL,
        TN_DISPOSABLE: '1',
        TOURBILLON_AGENT_TOKEN_SECRET: process.env.TOURBILLON_AGENT_TOKEN_SECRET,
      },
      encoding: 'utf8',
      timeout: 60_000,
    },
  );
  assert.notEqual(
    child.status,
    0,
    `failing assertion must be non-zero (status=${child.status} signal=${child.signal} stdout=${child.stdout} stderr=${child.stderr})`,
  );
  assert.notEqual(child.status, 143, 'must not be watchdog SIGTERM');
  assert.equal(child.signal, null);
  const childOut = `${child.stdout ?? ''}\n${child.stderr ?? ''}`;
  assert.match(childOut, /TN-FAIL-CLEAN:acquired-redis/, 'child acquired Redis before failing');
  assert.match(childOut, /TN-FAIL-CLEAN:acquired-pg/, 'child acquired Postgres before failing');
  assert.match(childOut, /deliberate failing control after acquiring PG and Redis/, 'induced failure is the acquire-then-fail assertion');
  recordVerdict('TN-FAIL-CLEAN-CONTROL', 'GREEN');
});


// ─── TB-363: what the BROWSER renders from the persisted rows (contract A1/A2/A5/A9/A11 + R2) ─
//
// The pre-existing cells certify the ROW; #363 was filed because the row rendered as NOTHING.
// These cells run the rows through the real client parser (chatItemsFromStoredMessages) with a
// FRESH independent reader — in-memory fakes do not count (A9).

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
const tb363Notices = (items: ReturnType<typeof chatItemsFromStoredMessages>) =>
  items.filter((i) => (i as { kind?: string }).kind === 'notice') as Array<{ stage?: string; text?: string }>;

async function tb363Cell(name: string, fn: (f: Awaited<ReturnType<typeof buildFixture>>) => Promise<void>) {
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

test('TN-TB363-A1-A9-DONE-VISIBLE', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-TB363-A1-A9-DONE-VISIBLE')) return;
  await tb363Cell('TN-TB363-A1-A9-DONE-VISIBLE', async (f) => {
    await publishProgress(progressEvent(f, { stage: 'done', status: 'succeeded', title: 'Ship the runbook' }));
    await waitFor('A1 row', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done') >= 1);
    await waitFor('A1 item', async () => tb363Notices(await tb363Items(f.t1)).length >= 1);
    const n = tb363Notices(await tb363Items(f.t1));
    assert.equal(n.length, 1, 'A9 fresh reader: exactly one rendered notice item');
    assert.equal(n[0]!.stage, 'done');
    assert.match(n[0]!.text!, /Ship the runbook/, 'the notice shows the task title');
    assert.equal(tb363Notices(await tb363Items(f.t2)).length, 0, 'nothing rendered on pin T2');
    assert.equal(tb363Notices(await tb363Items(f.t9)).length, 0, 'nothing rendered on usable T9');
  });
});

test('TN-TB363-A2-ASK-VISIBLE', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-TB363-A2-ASK-VISIBLE')) return;
  await tb363Cell('TN-TB363-A2-ASK-VISIBLE', async (f) => {
    await publishProgress(
      progressEvent(f, { stage: 'waiting_on_user', status: 'succeeded', detail: 'ask: confirm the vendor' }),
    );
    await waitFor('A2 item', async () => tb363Notices(await tb363Items(f.t1)).length >= 1);
    const n = tb363Notices(await tb363Items(f.t1));
    assert.equal(n.length, 1);
    assert.equal(n[0]!.stage, 'waiting_on_user');
    assert.match(n[0]!.text!, /confirm the vendor/, 'the full ask is visible, never a generic needs-input');
    assert.match(n[0]!.text!, /reply here/, 'the notice says how to answer');
  });
});

test('TN-TB363-A5-FAIL-VISIBLE', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-TB363-A5-FAIL-VISIBLE')) return;
  await tb363Cell('TN-TB363-A5-FAIL-VISIBLE', async (f) => {
    await publishProgress(
      progressEvent(f, { stage: 'failed', status: 'failed', detail: 'worker died (exit 137)' }),
    );
    await waitFor('A5 item', async () => tb363Notices(await tb363Items(f.t1)).length >= 1);
    const n = tb363Notices(await tb363Items(f.t1));
    assert.equal(n.length, 1);
    assert.equal(n[0]!.stage, 'failed', 'distinct from needs-input (M9)');
    // TB-HOTFIX-REDACT (MUST-3, written reason for the changed assertion): the visible
    // failed line is now a short friendly FAILURE line — the reason moved to the redacted
    // `technical` field shown behind the [data-error-details] toggle. Same honesty
    // (#340: a failure is a failure), different placement.
    assert.match(n[0]!.text!, /fail/i, 'the visible line says it failed');
    assert.match(
      (n[0] as { technical?: string }).technical ?? '',
      /worker died \(exit 137\)/,
      'the reason is in the redacted technical text (toggle body)',
    );
  });
});

test('TN-TB363-A11-TOOL-ONCE', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-TB363-A11-TOOL-ONCE')) return;
  await tb363Cell('TN-TB363-A11-TOOL-ONCE', async (f) => {
    // The concierge moved the task itself: the tool-path seam publishes through the SAME
    // publisher the scheduler uses. Then the runner settles the same transition.
    setChatTaskProgressPublisher((e) => publishProgress(e as unknown as Record<string, unknown>));
    const runId = 'tn-tool-run';
    publishChatTaskProgress({
      companyId: f.companyId,
      agentId: f.agentId,
      chatTaskId: f.taskId,
      runId,
      stage: 'done',
      status: 'succeeded',
      title: 'Ship the runbook',
    });
    await waitFor('A11 tool notice', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done') >= 1);
    await publishProgress(progressEvent(f, { stage: 'done', status: 'succeeded', title: 'Ship the runbook', runId }));
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(
      countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done'),
      1,
      'M14b: tool move + runner settle of one transition collapse to ONE row (same identity)',
    );
    const n = tb363Notices(await tb363Items(f.t1));
    assert.equal(n.length, 1, 'and ONE rendered item');
    assert.equal(n[0]!.stage, 'done');
  });
});

test('TN-TB363-A11-NO-WAKE', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-TB363-A11-NO-WAKE')) return;
  await tb363Cell('TN-TB363-A11-NO-WAKE', async (f) => {
    // TB-363 MUST-4 (PM Q1): a tool-sourced transition is a compact status LINE — the row and
    // the rendered item must land, but the notice itself must NOT wake a second reply: zero
    // model calls, zero assistant items.
    await publishProgress(
      progressEvent(f, {
        stage: 'waiting_on_user',
        status: 'succeeded',
        detail: 'ask: pick a vendor',
        source: 'tool',
      }),
    );
    await waitFor(
      'tool ask row',
      async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'waiting_on_user') >= 1,
    );
    await waitFor('tool ask item', async () => tb363Notices(await tb363Items(f.t1)).length >= 1);
    await new Promise((r) => setTimeout(r, 2500));
    assert.equal(f.models.a.callLog.filter((c) => c.notice).length, 0, 'MUST-4: tool-sourced notice starts ZERO model calls');
    assert.equal(
      (await tb363Items(f.t1)).filter((i) => (i as { kind?: string }).kind === 'assistant').length,
      0,
      'MUST-4: tool-sourced notice leaves ZERO assistant items',
    );
    assert.equal(tb363Notices(await tb363Items(f.t1)).length, 1, 'the status LINE itself is persisted and rendered');

    // `started` is line-only too (PM Q1): persisted, never a wake.
    await publishProgress(progressEvent(f, { stage: 'started', status: 'running' }));
    await waitFor('started row', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'started') >= 1);
    await new Promise((r) => setTimeout(r, 2000));
    assert.equal(f.models.a.callLog.filter((c) => c.notice).length, 0, 'MUST-4: started persists without a model wake');

    // Control: the runner-origin reactive stage DOES wake (the #339 go-between turn is alive).
    await publishProgress(progressEvent(f, { stage: 'done', status: 'succeeded' }));
    await waitFor('runner-origin wake', async () => f.models.a.callLog.some((c) => c.notice), 20_000);
  });
});

// TB-363 MUST-6: the main tool path — the concierge moves the task WHILE the origin thread
// turn is held busy. With Agent.sendSignal defaulting to ifActive 'deliver' these persists
// ride #queueForActiveRun (mid-turn injection) or come back 'blocked' and get swallowed;
// with ifActive:'persist' they store immediately, never touch the held turn, never wake.
test('TN-TB363-A11-NO-WAKE-BUSY', { timeout: 120_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-TB363-A11-NO-WAKE-BUSY')) return;
  await bridgeReset();
  await bridgeStart();
  const f = await buildFixture({ seedPin: 't2', holdUser: true });
  let held: Promise<unknown> | undefined;
  try {
    f.userSession.thread.switch({ threadId: f.t1 });
    held = f.userSession.sendMessage({ content: 'TN-HOLD-USER origin busy' });
    await waitFor('origin hold entered', async () => f.models.a.callLog.some((c) => c.identity === 'user'), 15_000);
    await waitFor('origin run id', async () => !!f.userSession.getCurrentRunId(), 15_000);
    const toolRun = 'tn-busy-tool-run';
    // Chronological order: the run starts, THEN the task asks the human. (Publishing the ask
    // before `started` would let the S1 resume-supersede rule hide the ask line by design.)
    await publishProgress(progressEvent(f, { stage: 'started', status: 'running', runId: `${toolRun}-b` }));
    await waitFor('started row during hold', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'started') >= 1, 15_000);
    // Distinct createdAt ms: S1's resume-supersede compares stored-row order, and same-ms
    // rows have no stable order — without the gap the ask can sort after `started` and be
    // (correctly, by that rule) hidden. The gap sits BETWEEN the stores so the two rows'
    // createdAt values are actually spaced (verdict 5c93eddd N-7).
    await new Promise((r) => setTimeout(r, 1100));
    await publishProgress(
      progressEvent(f, { stage: 'waiting_on_user', status: 'succeeded', detail: 'ask: pick a vendor', source: 'tool', runId: toolRun }),
    );
    // Rows must land DURING the held turn (ifActive persist), not queue into it or vanish.
    await waitFor('tool ask row during hold', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'waiting_on_user') >= 1, 15_000);
    const heldCall = f.models.a.callLog.find((c) => c.identity === 'user');
    assert.ok(heldCall, 'held user turn entered the model');
    assert.match(heldCall.blob, /TN-HOLD-USER/, 'the recorded call is the held user turn');
    assert.ok(!heldCall.blob.includes('is waiting on the human'), 'MUST-6: no notice text injected into the held turn model input');
    assert.ok(!heldCall.blob.includes('Background task started'), 'MUST-6: no started line injected into the held turn model input');
    assert.equal(f.models.a.callLog.filter((c) => c.notice).length, 0, 'MUST-6: zero notice model entries during hold');
    f.models.a.releaseChunks();
    await held;
    await new Promise((r) => setTimeout(r, 2000));
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'waiting_on_user'), 1, 'exactly one row for the ask transition');
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'started'), 1, 'exactly one row for the started transition');
    const notices = tb363Notices(await tb363Items(f.t1));
    // MUST-6's artifact is the STORED rows (asserted one-per-transition above). The S1
    // projection may legitimately collapse the ask (M17: a `started` projected after a
    // `waiting_on_user` for the same task supersedes it), so assert the render floor and
    // identity, not the exact count — R1's cells pin notice rendering itself.
    assert.ok(notices.length >= 1 && notices.length <= 2, `notices rendered ${notices.length} in [1,2]`);
    assert.ok(notices.some((n) => n.stage === 'started'), 'the started line is rendered');
    assert.ok(notices.every((n) => n.stage === 'started' || n.stage === 'waiting_on_user'), 'only this task\'s transitions');
    assert.equal(f.models.a.callLog.filter((c) => c.notice).length, 0, 'MUST-6: still zero notice model calls after release (never queued-then-woken)');
    assert.equal(
      (await tb363Items(f.t1)).filter((i) => (i as { kind?: string }).kind === 'assistant').length,
      1,
      'only the held user turn answered — zero extra assistant items during and after the hold',
    );
    recordVerdict('TN-TB363-A11-NO-WAKE-BUSY', 'GREEN');
  } catch (err) {
    recordVerdict('TN-TB363-A11-NO-WAKE-BUSY', 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    f.models.a.releaseChunks();
    setChatTaskProgressPublisher(null);
    await f.cleanup();
  }
});

// TB-363 MUST-7 (PM N-3): when the concierge tool's status line already covers a transition,
// a PURELY status runner reply collapses (A11b), but a reply carrying real content (a real
// question) still reaches the human: one notice row + the go-between content item, never a
// second notice row.
test('TN-TB363-N3-SUBSTANTIVE-KEPT', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-TB363-N3-SUBSTANTIVE-KEPT')) return;
  await tb363Cell('TN-TB363-N3-SUBSTANTIVE-KEPT', async (f) => {
    const runId = 'tn-n3-run';
    // 1) The tool's status line lands first (persisted, no wake).
    await publishProgress(
      progressEvent(f, { stage: 'waiting_on_user', status: 'succeeded', detail: 'ask: confirm the vendor', source: 'tool', runId }),
    );
    await waitFor('N3 tool line', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'waiting_on_user') >= 1);
    // 2) The runner settles the SAME transition with a real question: the go-between must
    //    still fire — as a transient wake: notice rows stay at ONE, content item appears.
    await publishProgress(
      progressEvent(f, { stage: 'waiting_on_user', status: 'succeeded', detail: 'ask: vendor A or B? I need your pick before deploying.', runId }),
    );
    await waitFor('N3 go-between woke', async () => f.models.a.callLog.some((c) => c.notice), 20_000);
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(
      countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'waiting_on_user'),
      1,
      'MUST-7: still exactly ONE stored notice row (the tool line) — the go-between is transient',
    );
    const n = tb363Notices(await tb363Items(f.t1));
    assert.equal(n.length, 1, 'and exactly ONE rendered notice');
    assert.equal(n[0]!.stage, 'waiting_on_user');
    const assistant = (await tb363Items(f.t1)).filter((i) => (i as { kind?: string }).kind === 'assistant');
    assert.ok(assistant.length >= 1, 'MUST-7: the runner go-between content item is present alongside the one notice');
    // 3) Status-only control: tool line then runner settle of `done` with NO detail collapses
    //    to one row and produces no extra wake (A11b unaffected by the MUST-7 rule).
    const doneRun = 'tn-n3-done';
    await publishProgress(progressEvent(f, { stage: 'done', status: 'succeeded', title: 'Ship the runbook', source: 'tool', runId: doneRun }));
    await waitFor('N3 done line', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done') >= 1);
    const noticesBefore = f.models.a.callLog.filter((c) => c.notice).length;
    await publishProgress(progressEvent(f, { stage: 'done', status: 'succeeded', title: 'Ship the runbook', runId: doneRun }));
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(
      countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done'),
      1,
      'status-only runner reply collapses with the tool line (ONE row)',
    );
    assert.equal(
      f.models.a.callLog.filter((c) => c.notice).length,
      noticesBefore,
      'status-only runner reply fires NO extra go-between turn',
    );
  });
});

test('TN-TB363-R2-NOTICE-POKE', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-TB363-R2-NOTICE-POKE')) return;
  await bridgeReset();
  await startRedisObserver();
  await bridgeStart();
  const f = await buildFixture({ seedPin: 't2' });
  try {
    await publishProgress(progressEvent(f, { stage: 'done', status: 'succeeded' }));
    await waitFor('R2 row', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done') >= 1);
    await waitFor(
      'R2 poke',
      async () =>
        redisTerminalLog.some(
          (e) => (e.payload as { type?: string })?.type === 'chat_task_notice',
        ),
    );
    const poke = redisTerminalLog
      .map((e) => e.payload as Record<string, unknown>)
      .find((p) => p.type === 'chat_task_notice')!;
    assert.equal(poke.threadId, f.t1, 'the open-page poke names the ORIGIN thread');
    assert.equal(poke.companyId, f.companyId);
    assert.equal(poke.stage, 'done');
    recordVerdict('TN-TB363-R2-NOTICE-POKE', 'GREEN');
  } catch (err) {
    recordVerdict('TN-TB363-R2-NOTICE-POKE', 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    await f.cleanup();
  }
});

test('TN-TBHOTFIX-FAILED-NOTICE-REDACT', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-TBHOTFIX-FAILED-NOTICE-REDACT')) return;
  await tb363Cell('TN-TBHOTFIX-FAILED-NOTICE-REDACT', async (f) => {
    // TB-HOTFIX-REDACT §7: a runner failure whose error text carries synthetic secrets
    // (sk- key + URL userinfo password). Exactly one failed notice; friendly visible line;
    // NO fixture secret in the visible line OR the stored row JSON; no model directives;
    // toggle closed by default (detailsOpen seam); redacted technical body is honest.
    // Fixtures are synthetic only. The postgres URL is assembled from fragments so the
    // literal never appears verbatim in this source file.
    const sk = 'sk-test-' + 'ABCDEFGHIJKLMNOPQRSTUVW';
    const pass = 'S3cretPass-' + 'Fixture';
    const url = 'postgres://' + 'alice:' + pass + '@db.example.test:5432/app';
    const detail = `provider error: connect ${url} Authorization: Bearer ${sk} ECONNREFUSED exit 137`;
    await publishProgress(progressEvent(f, { stage: 'failed', status: 'failed', detail }));
    await waitFor('failed row', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'failed') >= 1);
    await waitFor('failed item', async () => tb363Notices(await tb363Items(f.t1)).length >= 1);
    await new Promise((r) => setTimeout(r, 1200));
    const n = tb363Notices(await tb363Items(f.t1));
    assert.equal(n.length, 1, 'exactly one failed notice');
    const storedJson = JSON.stringify(await tnFreshMessages(f.t1));
    assert.ok(!storedJson.includes(sk), 'stored signal row JSON: no sk- fixture');
    assert.ok(!storedJson.includes(pass), 'stored signal row JSON: no userinfo-password fixture');
    const vis = n[0]!.text ?? '';
    assert.match(vis, /fail/i, 'friendly failure line');
    assert.ok(!vis.includes(sk) && !vis.includes(pass), 'visible line has no fixture secret');
    assert.ok(!/Tell the human/.test(vis), 'no model directives in the visible line');
    const item = n[0] as { detailsOpen?: boolean; technical?: string };
    assert.notEqual(item.detailsOpen, true, 'toggle closed by default (detailsOpen seam)');
    const tech = item.technical ?? '';
    assert.ok(
      tech.includes('ECONNREFUSED') || tech.includes('exit 137'),
      'redacted technical text is honest (survives for the toggle body)',
    );
    assert.ok(!tech.includes(sk) && !tech.includes(pass), 'technical body carries no fixture secret');
  });
});

test('TN-TBHOTFIX-CANCEL-SILENT', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-TBHOTFIX-CANCEL-SILENT')) return;
  await tb363Cell('TN-TBHOTFIX-CANCEL-SILENT', async (f) => {
    // TB-363 S2 (PIN, TB-HOTFIX-REDACT §7): a cancelled task stays silent. The runner's
    // claim guard never lets a cancelled transition reach emitProgress, and even a
    // cancel-shaped event on the channel is rejected by the shared accept set (S304-S2).
    // Observable boundary property: 0 notice rows, 0 woken turns.
    await publishProgress(progressEvent(f, { stage: 'cancelled', status: 'cancelled' }));
    await new Promise((r) => setTimeout(r, 2000));
    assert.equal(tb363Notices(await tb363Items(f.t1)).length, 0, 'cancel produces ZERO notice rows');
    assert.equal(f.models.a.callLog.filter((c) => c.notice).length, 0, 'cancel wakes ZERO model turns');
    assert.equal(
      (await tb363Items(f.t1)).filter((i) => (i as { kind?: string }).kind === 'assistant').length,
      0,
      'cancel leaves ZERO assistant items',
    );
  });
});

async function renderNoticeHtml(items: unknown[]): Promise<string> {
  const React = (await import('react')).default;
  (globalThis as { React?: unknown }).React = React;
  const { renderToStaticMarkup } = await import('react-dom/server');
  const { AgentChatView } = await import('../../components/assistant/agent-chat');
  const { initialAgentChatState } = await import('../agui/client/chat-state');
  const noop = () => {};
  return renderToStaticMarkup(
    React.createElement(AgentChatView, {
      phase: 'ready',
      setupError: null,
      state: { ...initialAgentChatState, items: items as never },
      draft: '',
      onDraftChange: noop,
      onSend: noop,
      onSteer: noop,
      onStop: noop,
      onToolDecision: noop,
      onDismissError: noop,
    }),
  );
}

test('TN-TB369-DONE-RESULT-VISIBLE', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-TB369-DONE-RESULT-VISIBLE')) return;
  await tb363Cell('TN-TB369-DONE-RESULT-VISIBLE', async (f) => {
    const RESULT = 'RESULT-ALPHA';
    const poll = await invokeDefaultPoller(progressEvent(f, { title: 'Ship the runbook' }), {
      outputText: RESULT,
      realPersist: true,
    });
    assert.ok((poll.started ?? 0) >= 1, 'the real poller started the run');
    await waitFor('done notice', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done') >= 1);
    const notices = tb363Notices(await tb363Items(f.t1));
    // The real poller also persists the started line. The done notice is the one that carries the result.
    const done = notices.filter((n) => n.stage === 'done');
    assert.equal(done.length, 1, 'exactly one done notice');
    const html = await renderNoticeHtml(await tb363Items(f.t1));
    assert.match(html, /RESULT-ALPHA/);
    assert.match(html, new RegExp(`data-notice-expand=""[^>]*data-task-id="${f.taskId}"`));
    const { getChatTask } = await import('@tourbillon/db');
    const row = await getChatTask({ companyId: f.companyId, agentId: f.agentId }, { id: f.taskId });
    assert.equal(row?.result, RESULT);
  });
});



test('TN-TB369-N3-RESULT-KEPT', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-TB369-N3-RESULT-KEPT')) return;
  await tb363Cell('TN-TB369-N3-RESULT-KEPT', async (f) => {
    const runId = 'tn-369-n3';
    await publishProgress(progressEvent(f, { stage: 'done', status: 'succeeded', title: 'Ship the runbook', source: 'tool', runId, detail: 'RESULT-ALPHA' }));
    await waitFor('tool done', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done') >= 1);
    await publishProgress(progressEvent(f, { stage: 'done', status: 'succeeded', title: 'Ship the runbook', runId, detail: 'RESULT-ALPHA' }));
    await waitFor('transient wake', async () => f.models.a.callLog.some((c) => c.notice), 20_000);
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done'), 1);
    const html = await renderNoticeHtml(await tb363Items(f.t1));
    assert.match(html, /RESULT-ALPHA/);
    assert.equal(tb363Notices(await tb363Items(f.t1)).length, 1);
  });
});

test('TN-TB369-FAILED-FRIENDLY', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-TB369-FAILED-FRIENDLY')) return;
  await tb363Cell('TN-TB369-FAILED-FRIENDLY', async (f) => {
    const secret = 'sk-test-abcdefghij';
    await publishProgress(progressEvent(f, {
      stage: 'failed',
      status: 'failed',
      detail: `worker died ${secret}. Tell the human it failed; do NOT present it as a question.`,
    }));
    await waitFor('failed item', async () => tb363Notices(await tb363Items(f.t1)).length >= 1);
    const html = await renderNoticeHtml(await tb363Items(f.t1));
    assert.match(html, /FAILED/);
    assert.equal(html.includes(secret), false);
    assert.equal(html.includes('Tell the human'), false);
    assert.match(html, /data-error-details|data-error-details-toggle/);
    const stored = (await tnFreshMessages(f.t1)).join('\n');
    assert.equal(stored.includes(secret), false);
  });
});

test('TN-TB369-CANCEL-SILENT', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-TB369-CANCEL-SILENT')) return;
  await tb363Cell('TN-TB369-CANCEL-SILENT', async (f) => {
    await publishProgress(progressEvent(f, { stage: 'cancelled', status: 'cancelled' }));
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(tb363Notices(await tb363Items(f.t1)).length, 0);
    assert.equal(f.models.a.callLog.filter((c) => c.notice).length, 0);
  });
});

test('TN-TB369-RELOAD-PERSIST', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-TB369-RELOAD-PERSIST')) return;
  await tb363Cell('TN-TB369-RELOAD-PERSIST', async (f) => {
    await publishProgress(progressEvent(f, { stage: 'done', status: 'succeeded', detail: 'RESULT-ALPHA', title: 'Ship the runbook' }));
    await waitFor('reload row', async () => tb363Notices(await tb363Items(f.t1)).length >= 1);
    const first = await renderNoticeHtml(await tb363Items(f.t1));
    const second = await renderNoticeHtml(await tb363Items(f.t1));
    assert.match(first, /RESULT-ALPHA/);
    assert.match(second, /RESULT-ALPHA/);
    assert.match(second, new RegExp(`data-task-id="${f.taskId}"`));
    assert.equal(tb363Notices(await tb363Items(f.t1)).length, 1);
  });
});

test('TN-TB369-XTENANT-DENIED', { timeout: 90_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-TB369-XTENANT-DENIED')) return;
  await bridgeReset();
  await bridgeStart();
  const f = await buildFixture({ seedPin: 't2', extraTaskOnB: true });
  try {
    await publishProgress(progressEvent(f, { stage: 'done', status: 'succeeded', detail: 'RESULT-ALPHA' }));
    await waitFor('A context', async () => tnSignalRecords({ taskId: f.taskId }).some((row) => row.contextThreadId === f.t1), 20_000);
    const queued = tnSignalRecords({ taskId: f.taskId }).find((row) => row.contextThreadId === f.t1);
    assert.equal(queued?.contextCompanyId, f.companyId);
    const { createChatRequestContext } = await import('@/lib/chat');
    const ctx = await createChatRequestContext(f.recordA as never, { threadId: f.t1 });
    const { getMyTaskTool } = await import('../../../../packages/mastra/src/tools/chat-task-tools');
    const denied = (await getMyTaskTool.execute!({ id: f.taskIdB }, { requestContext: ctx } as never)) as {
      error?: string;
      task?: unknown;
    };
    assert.equal(denied.error, 'task_not_found');
    assert.equal(denied.task, undefined);
    assert.equal(JSON.stringify(denied).includes(f.taskIdB) === false || denied.error === 'task_not_found', true);
    assert.equal(JSON.stringify(denied).includes('Title'), false);
    recordVerdict('TN-TB369-XTENANT-DENIED', 'GREEN');
  } catch (err) {
    recordVerdict('TN-TB369-XTENANT-DENIED', 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    setChatTaskProgressPublisher(null);
    await f.cleanup();
  }
});

/* ══ TB-364 (PR #370) task-notification cells — gate d893892 §2/§4.3 ════════════════
 * Seven TN-TB364-* cells over REAL Postgres + Redis (contract §7): the failed/waiting/
 * discarded markers, the idempotency key and the attempts cap must be facts of storage
 * written by the SAME server functions the AG-UI route calls (persistRunOutcomeMarker,
 * persistQueueMarkerRow, persistDiscardMarker, claimAguiRun) and read back by the
 * INDEPENDENT PostgresStore reader (tnFreshMessages) — a fresh browser with cleared
 * client storage sees the same state. Fixtures synthetic only.
 * ═══════════════════════════════════════════════════════════════════════════════════ */
import {
  persistRunOutcomeMarker,
  persistQueueMarkerRow,
  persistDiscardMarker,
  isKeyDiscarded,
  classifyRunFailure,
  DISCARDED_PLACEHOLDER_TEXT,
  type MarkerSessionLike,
} from '@/lib/agui/failure-marker';
import { claimAguiRun } from '@/lib/agui/run-claims';

const TN364_SK_BODY = "tn9F2aB7cD1eF3aB6c";
const tn364Sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tn364Rnd = () => Math.random().toString(36).slice(2, 10);

function tn364ResourceId(f: Awaited<ReturnType<typeof buildFixture>>): string {
  try {
    return sessionIdentityOf(f.userSession as unknown as object).resourceId;
  } catch {
    return "company-" + f.companyId + ":chat:tn364";
  }
}

function tn364Session(f: Awaited<ReturnType<typeof buildFixture>>) {
  return f.userSession as unknown as MarkerSessionLike;
}

async function tn364UserItems(threadId: string) {
  // Storage list order is the read contract (the existing TN cells pin it); only
  // the seeded sentinel is hidden. No re-sorting here.
  const items = await tb363Items(threadId);
  const keep = items.filter(
    (i) =>
      (i as { kind?: string }).kind === "user" &&
      !String((i as { text?: string }).text ?? "").startsWith("TN-USABLE-SENTINEL"),
  );
  return keep as unknown as Array<Record<string, unknown>>;
}

async function tn364Row(f: Awaited<ReturnType<typeof buildFixture>>, needle: string): Promise<Record<string, unknown> | undefined> {
  for (const raw of await tnFreshMessages(f.t1)) {
    if (!raw.includes(needle)) continue;
    try {
      const o = JSON.parse(raw) as Record<string, unknown>;
      if (typeof o.content === "string") o.content = JSON.parse(o.content as string);
      return o;
    } catch {
      /* blob fallback row */
    }
  }
  return undefined;
}

async function tn364Cell(
  name: string,
  fn: (f: Awaited<ReturnType<typeof buildFixture>>) => Promise<void>,
  opts: { holdUser?: boolean } = {},
): Promise<void> {
  if (opts.holdUser === true) {
    await bridgeReset();
    await bridgeStart();
  }
  const f = await buildFixture({ seedPin: "t2", holdUser: opts.holdUser === true });
  try {
    await fn(f);
    recordVerdict(name, "GREEN");
  } catch (err) {
    recordVerdict(name, "RED", err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    f.models.a.releaseChunks();
    setChatTaskProgressPublisher(null);
    await f.cleanup();
  }
}

test('TN-TB364-A2-FAILED-PERSIST', { timeout: 120_000 }, async (t) => {
  if (await skipIfIncompatible(t, "TN-TB364-A2-FAILED-PERSIST")) return;
  await tn364Cell("TN-TB364-A2-FAILED-PERSIST", async (f) => {
    f.userSession.thread.switch({ threadId: f.t1 });
    const key = "tb364-a2-key-0001";
    const text = "TN-TB364 A2 deploy the runbook";
    await f.userSession.sendMessage({ content: text });
    await waitFor("A2 user row stored", async () => (await tnFreshText(f.t1)).includes("deploy the runbook"), 20_000);
    const cred = "sk" + "-" + TN364_SK_BODY;
    const failure = classifyRunFailure({
      engineText: "litellm upstream 503 credential " + cred + " rejected, no fallback model group",
      status: 503,
    });
    assert.ok(!failure.technical.includes(TN364_SK_BODY), "precondition: classifyRunFailure redacts the credential");
    await persistRunOutcomeMarker(tn364Session(f), {
      resourceId: tn364ResourceId(f),
      threadId: f.t1,
      clientMessageId: key,
      text,
      ok: false,
      failure,
      newId: () => "tb364-a2-marker-" + tn364Rnd(),
    });
    await waitFor("A2 failed marker in PG", async () => /"tb364State"\s*:\s*"failed"/.test(await tnFreshText(f.t1)), 20_000);
    const blob = await tnFreshText(f.t1);
    assert.ok(!blob.includes(TN364_SK_BODY), "A26: the raw credential never reaches real PG storage");
    assert.ok(blob.includes("tb364Key"), "A2: the marker key is a fact of storage");
    const users = await tn364UserItems(f.t1);
    const item = users.find((i) => i.text === text);
    assert.ok(item, "fresh reader renders the failed user item (R2 writable + readable)");
    assert.equal(item!["delivery"], "failed");
    assert.equal(item!["clientMessageId"], key);
    const bag = item!["failure"] as { technical?: string; fromServer?: boolean; friendly?: { title?: string } } | undefined;
    assert.ok(bag, "failure bag set");
    assert.ok(bag!.technical && !bag!.technical!.includes(TN364_SK_BODY), "A26: failure.technical is clean");
    assert.equal(bag!.fromServer, true);
    assert.ok(bag!.friendly && bag!.friendly!.title!.length > 0, "A24: friendly copy present");
    const keyed = (await tnFreshMessages(f.t1)).filter((m) => m.includes("tb364Key") && m.includes(key));
    assert.equal(keyed.length, 1, "A2/A3: the marker write is a same-id rewrite — exactly ONE keyed user row");
    assert.ok(keyed[0]!.includes("deploy the runbook"), "A2: the rewrite keeps the original user text in its text part");
  });
});

test('TN-TB364-A7-KEY-RACE', { timeout: 120_000 }, async (t) => {
  if (await skipIfIncompatible(t, "TN-TB364-A7-KEY-RACE")) return;
  await tn364Cell("TN-TB364-A7-KEY-RACE", async (f) => {
    f.userSession.thread.switch({ threadId: f.t1 });
    const resourceId = tn364ResourceId(f);
    const session = tn364Session(f);
    // Route-level single-run guarantee (A7(g), M6/M34): the claim is synchronous — two
    // concurrent identical sends, exactly one wins; release re-arms it.
    const c1 = claimAguiRun(f.userSession as unknown as object, resourceId, f.t1);
    assert.ok(c1, "first claim wins");
    const c2 = claimAguiRun(f.userSession as unknown as object, resourceId, f.t1);
    assert.equal(c2, null, "A7(g): a concurrent identical claim is refused (no second run)");
    c1!.release();
    const c3 = claimAguiRun(f.userSession as unknown as object, resourceId, f.t1);
    assert.ok(c3, "claim re-acquirable after release");
    c3!.release();
    // Storage-level race: three tabs persist the failed marker for the SAME key at once.
    const key = "tb364-a7-key-0002";
    const text = "TN-TB364 A7 double fire";
    await f.userSession.sendMessage({ content: text });
    await waitFor("A7 user row stored", async () => (await tnFreshText(f.t1)).includes("double fire"), 20_000);
    const write = () =>
      persistRunOutcomeMarker(session, {
        resourceId,
        threadId: f.t1,
        clientMessageId: key,
        text,
        ok: false,
        failure: classifyRunFailure({ engineText: "upstream 500 boom", status: 500 }),
        newId: () => "tb364-a7-" + Math.random().toString(36).slice(2, 8),
      });
    await Promise.all([write(), write(), write()]);
    await waitFor("A7 failed marker", async () => /"tb364State"\s*:\s*"failed"/.test(await tnFreshText(f.t1)), 20_000);
    const keyed = (await tnFreshMessages(f.t1)).filter((m) => m.includes("tb364Key") && m.includes(key));
    assert.equal(keyed.length, 1, "A7(g)/M5: concurrent same-key marker writes collapse to ONE keyed row");
    const users = await tn364UserItems(f.t1);
    const item = users.find((i) => i.clientMessageId === key);
    assert.ok(item && item["delivery"] === "failed", "fresh reader shows the single failed item");
  });
});

test('TN-TB364-A12-ORDER', { timeout: 150_000 }, async (t) => {
  if (await skipIfIncompatible(t, "TN-TB364-A12-ORDER")) return;
  await tn364Cell("TN-TB364-A12-ORDER", async (f) => {
    f.userSession.thread.switch({ threadId: f.t1 });
    const resourceId = tn364ResourceId(f);
    const session = tn364Session(f);
    const m1 = "TN-TB364 A12 first message";
    const m2 = "TN-TB364 A12 second message";
    const m3 = "TN-TB364 A12 third message";
    const tb364A12k1 = "tb364-a12-k1-" + tn364Rnd();
    const tb364A12k2 = "tb364-a12-k2-" + tn364Rnd();
    const tb364A12k3 = "tb364-a12-k3-" + tn364Rnd();
    await f.userSession.sendMessage({ content: m1 });
    await waitFor("A12 user row", async () => (await tnFreshText(f.t1)).includes("first message"), 20_000);
    await persistRunOutcomeMarker(session, {
      resourceId,
      threadId: f.t1,
      clientMessageId: (tb364A12k1),
      text: m1,
      ok: false,
      failure: classifyRunFailure({ engineText: "upstream 502 bad gateway", status: 502 }),
      newId: () => "tb364-a12-m1-" + tn364Rnd(),
    });
    await tn364Sleep(1100);
    await persistQueueMarkerRow(session, {
      resourceId,
      threadId: f.t1,
      clientMessageId: (tb364A12k2),
      text: m2,
      newId: () => "tb364-a12-q2-" + tn364Rnd(),
    });
    await tn364Sleep(1100);
    await persistQueueMarkerRow(session, {
      resourceId,
      threadId: f.t1,
      clientMessageId: (tb364A12k3),
      text: m3,
      newId: () => "tb364-a12-q3-" + tn364Rnd(),
    });
    await waitFor("A12 waiting rows", async () => /"tb364State"\s*:\s*"waiting"/.test(await tnFreshText(f.t1)), 20_000);
    await tn364Sleep(1100);
    const users = await tn364UserItems(f.t1);
    assert.deepEqual(users.map((i) => i.text), [m1, m2, m3], "A12/M44: fresh reader renders strict send order");
    assert.deepEqual(users.map((i) => i["delivery"]), ["failed", "waiting", "waiting"]);
    const keys = users.map((i) => i.clientMessageId);
    assert.equal(new Set(keys).size, 3, "A12(b): three distinct keys survive");
    // A12(c): waiting rows are not role user — the model-context path can never feed them.
    const raw2 = (await tnFreshMessages(f.t1)).filter((m) => m.includes((tb364A12k2)));
    assert.ok(raw2.length >= 1, "A12: waiting row persisted server-side during the busy turn");
    for (const raw of raw2) {
      assert.ok(raw.includes("tb364-queue") && raw.includes("tb364Key"), "A12/M42: the queued follow-up is a marker-tagged signal row");
      assert.ok(!raw.includes("\"text\":\"" + m2), "A12/M42: the queued text never sits in a prompt-bound text part");
    }
  });
});

test('TN-TB364-A23-CAP-PERSIST', { timeout: 120_000 }, async (t) => {
  if (await skipIfIncompatible(t, "TN-TB364-A23-CAP-PERSIST")) return;
  await tn364Cell("TN-TB364-A23-CAP-PERSIST", async (f) => {
    f.userSession.thread.switch({ threadId: f.t1 });
    const resourceId = tn364ResourceId(f);
    const session = tn364Session(f);
    const key = "tb364-a23-key-0003";
    const text = "TN-TB364 A23 capped retry";
    await f.userSession.sendMessage({ content: text });
    await waitFor("A23 user row", async () => (await tnFreshText(f.t1)).includes("capped retry"), 20_000);
    const failure = classifyRunFailure({ engineText: "upstream 502 bad gateway", status: 502 });
    const failAgain = () =>
      persistRunOutcomeMarker(session, {
        resourceId,
        threadId: f.t1,
        clientMessageId: key,
        text,
        ok: false,
        failure,
        newId: () => "tb364-a23-marker-" + tn364Rnd(),
      });
    await failAgain();
    await failAgain();
    await waitFor("A23 attempts=2 in PG", async () => /"tb364Attempts"\s*:\s*2\b/.test(await tnFreshText(f.t1)), 20_000);
    let users = await tn364UserItems(f.t1);
    let item = users.find((i) => i.clientMessageId === key);
    assert.ok(item, "A23: failed item visible to a fresh reader");
    assert.equal(item!["attempts"], 2, "A23/M47: retry counter persisted across heartbeats");
    assert.equal(item!["delivery"], "failed");
    // A23(b): the STORED counter is the fact the client uses to enforce AUTO_RETRY_CAP=3
    // (agent-chat-client.ts). The server keeps incrementing; the counter must survive a
    // reload, or a cleared client would reset the cap.
    await failAgain();
    await waitFor("A23 attempts=3 in PG", async () => /"tb364Attempts"\s*:\s*3\b/.test(await tnFreshText(f.t1)), 20_000);
    await failAgain();
    const blob = await tnFreshText(f.t1);
    assert.ok(/"tb364Attempts"\s*:\s*4\b/.test(blob), "A23(b): the counter past the client cap is still recorded verbatim");
    // A23(c): a success clears the failure but keeps the counter fact.
    await persistRunOutcomeMarker(session, {
      resourceId,
      threadId: f.t1,
      clientMessageId: key,
      text,
      ok: true,
      newId: () => "tb364-a23-marker-" + tn364Rnd(),
    });
    await waitFor("A23 sent state", async () => /"tb364State"\s*:\s*"sent"/.test(await tnFreshText(f.t1)), 20_000);
    users = await tn364UserItems(f.t1);
    item = users.find((i) => i.clientMessageId === key);
    assert.ok(item && item!["delivery"] === "delivered", "A23: success clears the failed chip");
    assert.ok(
      /"tb364Attempts"\s*:\s*4\b/.test(await tnFreshText(f.t1)),
      "A23: the persisted attempts counter survives the sent transition in storage",
    );
  });
});

test('TN-TB364-A28-QUEUE-PERSIST', { timeout: 120_000 }, async (t) => {
  if (await skipIfIncompatible(t, "TN-TB364-A28-QUEUE-PERSIST")) return;
  await tn364Cell("TN-TB364-A28-QUEUE-PERSIST", async (f) => {
    f.userSession.thread.switch({ threadId: f.t1 });
    const resourceId = tn364ResourceId(f);
    const session = tn364Session(f);
    const m2 = "TN-TB364 A28 queued follow-up two";
    const m3 = "TN-TB364 A28 queued follow-up three";
    await persistQueueMarkerRow(session, {
      resourceId, threadId: f.t1, clientMessageId: "tb364-a28-k2", text: m2, newId: () => "tb364-a28-q2-" + tn364Rnd(),
    });
    await tn364Sleep(1100);
    await persistQueueMarkerRow(session, {
      resourceId, threadId: f.t1, clientMessageId: "tb364-a28-k3", text: m3, newId: () => "tb364-a28-q3-" + tn364Rnd(),
    });
    await waitFor("A28 waiting rows in PG", async () => (await tnFreshText(f.t1)).includes("tb364-a28-k3"), 20_000);
    await tn364Sleep(1100);
    const users = await tn364UserItems(f.t1);
    assert.deepEqual(users.map((i) => i["delivery"]), ["waiting", "waiting"], "A28/M41: fresh reader sees both queued rows as waiting");
    assert.deepEqual(users.map((i) => i.text), [m2, m3], "A28: original texts survive the server-side persist");
    assert.deepEqual(users.map((i) => i.clientMessageId), ["tb364-a28-k2", "tb364-a28-k3"]);
    // Storage contract: the queued row carries an EMPTY text part; the human text lives
    // only in the marker bag (this is what keeps it out of every model context).
    const row = await tn364Row(f, "tb364-a28-k2");
    assert.ok(row, "A28: the waiting row is a real stored row");
    const content = row!["content"] as { parts?: Array<{ text?: string }>; metadata?: Record<string, unknown> };
    assert.equal(content!.parts?.[0]?.text, "", "A28: queued row ships an empty text part");
    const meta = (content!["metadata"] ?? {}) as Record<string, unknown>;
    const sig = meta.signal as { attributes?: Record<string, unknown> } | undefined;
    const bag = ((meta.tb364 as Record<string, unknown> | undefined) ?? (sig ? sig.attributes : undefined) ?? meta) as Record<string, unknown>;
    assert.equal(bag.tb364Text, m2, "A28: original text lives in the marker bag");
    assert.equal(bag.tb364State, "waiting");
  });
});

test('TN-TB364-A30-RETRY-BUSY-NOTICE', { timeout: 150_000 }, async (t) => {
  if (await skipIfIncompatible(t, "TN-TB364-A30-RETRY-BUSY-NOTICE")) return;
  await bridgeReset();
  await bridgeStart();
  const f = await buildFixture({ seedPin: "t2", holdUser: true });
  let held: Promise<unknown> | undefined;
  try {
    f.userSession.thread.switch({ threadId: f.t1 });
    // A retry-class turn occupies the thread (the retry path re-enters with the same
    // clientMessageId; the claim machinery above pins single-run). Notices that arrive
    // while it is busy must be HELD + persisted, never injected into its model input,
    // and delivered exactly once after it settles.
    held = f.userSession.sendMessage({ content: "TN-HOLD-USER A30 busy retry turn" });
    await waitFor("A30 busy turn entered", async () => f.models.a.callLog.some((c) => c.identity === "user"), 15_000);
    await waitFor("A30 run id", async () => !!f.userSession.getCurrentRunId(), 15_000);
    await publishProgress(progressEvent(f, { stage: "started", status: "running", runId: "a30-tool-run-b" }));
    await waitFor("A30 started row during busy", async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, "started") >= 1, 15_000);
    await new Promise((r) => setTimeout(r, 1100));
    await publishProgress(
      progressEvent(f, { stage: "waiting_on_user", status: "succeeded", detail: "ask: approve the retry", source: "tool", runId: "a30-tool-run" }),
    );
    await waitFor("A30 ask row during busy", async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, "waiting_on_user") >= 1, 15_000);
    const busyCall = f.models.a.callLog.find((c) => c.identity === "user");
    assert.ok(busyCall, "A30: busy turn entered the model");
    assert.ok(!busyCall.blob.includes("is waiting on the human"), "A30: notice NOT injected into the busy model input");
    assert.ok(!busyCall.blob.includes("approve the retry"), "A30: ask detail NOT injected into the busy model input");
    assert.equal(f.models.a.callLog.filter((c) => c.notice).length, 0, "A30: zero notice model calls while busy");
    f.models.a.releaseChunks();
    await held;
    await new Promise((r) => setTimeout(r, 2000));
    assert.equal(countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, "waiting_on_user"), 1, "A30: ask delivered exactly once after settle");
    const notices = tb363Notices(await tb363Items(f.t1));
    assert.ok(notices.length >= 1, "A30: the held notice renders to the human after settle");
    assert.equal(f.models.a.callLog.filter((c) => c.notice).length, 0, "A30: still zero notice model wakes after settle");
    recordVerdict("TN-TB364-A30-RETRY-BUSY-NOTICE", "GREEN");
  } catch (err) {
    recordVerdict("TN-TB364-A30-RETRY-BUSY-NOTICE", "RED", err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    f.models.a.releaseChunks();
    setChatTaskProgressPublisher(null);
    await f.cleanup();
  }
});

test('TN-TB364-A35-DISCARD-CONTEXT', { timeout: 150_000 }, async (t) => {
  if (await skipIfIncompatible(t, "TN-TB364-A35-DISCARD-CONTEXT")) return;
  await tn364Cell("TN-TB364-A35-DISCARD-CONTEXT", async (f) => {
    f.userSession.thread.switch({ threadId: f.t1 });
    const resourceId = tn364ResourceId(f);
    const session = tn364Session(f);
    const key = "tb364-a35-key-0035";
    const text = "TN-TB364 A35 the secret ingredient is saffron123";
    await f.userSession.sendMessage({ content: text });
    await waitFor("A35 user row", async () => (await tnFreshText(f.t1)).includes("saffron123"), 20_000);
    // Real flow: the send failed, its marker is stored, and only THEN the human discards it.
    await persistRunOutcomeMarker(session, {
      resourceId,
      threadId: f.t1,
      clientMessageId: key,
      text,
      ok: false,
      failure: classifyRunFailure({ engineText: "upstream 502 boom", status: 502 }),
      newId: () => "tb364-a35-f-" + tn364Rnd(),
    });
    await waitFor("A35 failed state", async () => /"tb364State"\s*:\s*"failed"/.test(await tnFreshText(f.t1)), 20_000);
    await persistDiscardMarker(session, {
      resourceId,
      threadId: f.t1,
      clientMessageId: key,
      newId: () => "tb364-a35-discard-" + tn364Rnd(),
    });
    await waitFor("A35 discarded state", async () => /"tb364State"\s*:\s*"discarded"/.test(await tnFreshText(f.t1)), 20_000);
    const blob = await tnFreshText(f.t1);
    assert.ok(blob.includes(DISCARDED_PLACEHOLDER_TEXT), "A35: the stored row now carries the placeholder");
    const users = await tn364UserItems(f.t1);
    const item = users.find((i) => i.clientMessageId === key);
    assert.ok(item && item!["delivery"] === "discarded", "A35/M51: fresh reader renders the discarded chip");
    // A35(c)/M50: a LATER model call must not see the discarded text — only the placeholder.
    const before = f.models.a.callLog.length;
    await f.userSession.sendMessage({ content: "TN-TB364 A35 what was the ingredient?" });
    const call = f.models.a.callLog.slice(before).find((c) => !c.notice && c.blob.includes("what was the ingredient"));
    assert.ok(call, "A35: second turn reached the model");
    assert.ok(
      !call!.blob.includes("\"text\":\"TN-TB364 A35 the secret ingredient"),
      "A35/M50: the discarded text never sits in a prompt-bound text part of a later call",
    );
    assert.ok(call!.blob.includes("not sent"), "A35: the model sees the placeholder in its place");
    assert.ok(await isKeyDiscarded(session, f.t1, key), "A35: the discarded key is durably marked (replay-proof)");
  });
});

/* ══ TB-389 (#389) AC3/AC4 boundary cells — the RENDERED transcript is the oracle ══════
 * The 8 Dec symptoms (a second "started", a replayed prompt, unanswered follow-ups) are
 * certified here against what the BROWSER renders (AC5): rows are read back by the
 * INDEPENDENT PostgresStore reader and pushed through the real client parser
 * (chatItemsFromStoredMessages). "Answered" is a rendered assistant item after
 * each user turn — not just a storage fact.
 * ═══════════════════════════════════════════════════════════════════════════════════ */

test('TN-TB389-AC3-PROMPT-ONCE', { timeout: 150_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-TB389-AC3-PROMPT-ONCE')) return;
  await tb363Cell('TN-TB389-AC3-PROMPT-ONCE', async (f) => {
    f.userSession.thread.switch({ threadId: f.t1 });
    const token = 'ac3-' + tn364Rnd();
    const prompt = `TN-TB389 AC3 deep research request ${token}`;
    // Turn 1: the human's original request — the turn that spawned the task.
    await f.userSession.sendMessage({ content: prompt });
    await waitFor('AC3 user row stored', async () => (await tnFreshText(f.t1)).includes(token), 20_000);

    // The full lifecycle across two attempts: started → needs_review (failure WITH a
    // reason) → retrying (the AC1 stage replacing a second started) → done.
    const run1 = 'tb389-ac3-run-1';
    const run2 = 'tb389-ac3-run-2';
    await publishProgress(progressEvent(f, { stage: 'started', status: 'running', runId: run1 }));
    await waitFor('AC3 started row', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'started') >= 1, 15_000);
    await publishProgress(progressEvent(f, { stage: 'needs_review', status: 'failed', runId: run1, detail: 'upstream 502 after 3 attempts' }));
    await waitFor('AC3 needs_review row', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'needs_review') >= 1, 15_000);
    await waitFor('AC3 failure wake', async () => f.models.a.callLog.some((c) => c.notice), 30_000);
    await publishProgress(progressEvent(f, { stage: 'retrying', status: 'running', runId: run2 }));
    await waitFor('AC3 retrying row', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'retrying') >= 1, 15_000);
    await publishProgress(progressEvent(f, { stage: 'done', status: 'succeeded', runId: run2 }));
    await waitFor('AC3 done row', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'done') >= 1, 15_000);
    // Let the done wake turn finish so the final render covers the fully settled thread.
    await waitFor('AC3 settle wake', async () => f.models.a.callLog.filter((c) => c.notice).length >= 2, 30_000);
    await tn364Sleep(1200);

    // AC3 oracle — what the browser renders across start, failure and retry: the
    // original prompt appears EXACTLY ONCE and is not replayed into any other item.
    const items = await tb363Items(f.t1);
    const promptItems = items.filter(
      (i) => (i as { kind?: string }).kind === 'user' && String((i as { text?: string }).text ?? '').includes(token),
    );
    assert.equal(promptItems.length, 1, 'AC3: the original prompt renders exactly once');
    const replayed = items.filter((i) => JSON.stringify(i).includes(token));
    assert.equal(replayed.length, 1, 'AC3: no notice/assistant item replays the prompt');
    // AC1 at the boundary: one started, in lifecycle order — the retry is a `retrying`
    // notice, never a second started.
    assert.deepEqual(
      tb363Notices(items).map((n) => n.stage),
      ['started', 'needs_review', 'retrying', 'done'],
      'AC3/AC1: exactly one notice per lifecycle stage, in order',
    );
    const failure = tb363Notices(items).find((n) => n.stage === 'needs_review');
    assert.ok(failure && /upstream 502/.test(failure.text ?? ''), 'AC2: the failure notice states the reason');
    // Exactly ONE user turn ever reached the model: the task lifecycle never re-ran it.
    assert.equal(f.models.a.callLog.filter((c) => !c.notice).length, 1, 'AC3: one user turn reached the model');
  });
});

test('TN-TB389-AC4-FOLLOWUPS-ANSWERED', { timeout: 150_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-TB389-AC4-FOLLOWUPS-ANSWERED')) return;
  await tb363Cell('TN-TB389-AC4-FOLLOWUPS-ANSWERED', async (f) => {
    f.userSession.thread.switch({ threadId: f.t1 });
    const rnd = tn364Rnd();
    const prompt = `TN-TB389 AC4 queue the research ${rnd}`;
    const fu1 = `TN-TB389 AC4 follow-up one ${rnd}`;
    const fu2 = `TN-TB389 AC4 follow-up two ${rnd}`;
    // Turn 1: the request that spawns the task; the concierge answers and the run ends.
    await f.userSession.sendMessage({ content: prompt });
    await waitFor('AC4 turn-1 row', async () => (await tnFreshText(f.t1)).includes(prompt), 20_000);
    // The task starts (a start never wakes a turn): it is now pending in the background.
    await publishProgress(progressEvent(f, { stage: 'started', status: 'running', runId: 'tb389-ac4-run-1' }));
    await waitFor('AC4 started row', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'started') >= 1, 15_000);
    assert.equal(f.models.a.callLog.filter((c) => c.notice).length, 0, 'AC4: a start consumes no concierge turn');
    // AC4 core: a follow-up sent BETWEEN task start and task settle gets its own turn
    // and a rendered assistant answer — it is not queued behind, merged with, or
    // dropped by the task machinery. (The queued start signal rides along in the
    // follow-up's turn prompt — the designed signal-delivery path — so the answer is
    // any assistant item, not marker-specific.)
    await f.userSession.sendMessage({ content: fu1 });
    await waitFor(
      'AC4 fu1 answered',
      async () => {
        const items = await tb363Items(f.t1);
        const idx = items.findIndex(
          (i) => (i as { kind?: string }).kind === 'user' && String((i as { text?: string }).text ?? '').includes('follow-up one'),
        );
        return (
          idx >= 0 &&
          items.slice(idx + 1).some((i) => (i as { kind?: string }).kind === 'assistant')
        );
      },
      30_000,
    );
    // The task settles as needs_review (with a reason): the go-between wake fires.
    await publishProgress(
      progressEvent(f, { stage: 'needs_review', status: 'failed', runId: 'tb389-ac4-run-1', detail: 'runner parked: upstream 500' }),
    );
    await waitFor('AC4 needs_review row', async () => countNoticeMessages(await tnFreshMessages(f.t1), f.taskId, 'needs_review') >= 1, 15_000);
    await waitFor('AC4 wake woke', async () => f.models.a.callLog.some((c) => c.notice), 30_000);
    await tn364Sleep(1500);
    // AC4: a follow-up sent AFTER the settle is still answered — the wake turn did not
    // starve it, and the wake did not swallow it.
    await f.userSession.sendMessage({ content: fu2 });
    await waitFor(
      'AC4 fu2 answered',
      async () => {
        const items = await tb363Items(f.t1);
        const idx = items.findIndex(
          (i) => (i as { kind?: string }).kind === 'user' && String((i as { text?: string }).text ?? '').includes('follow-up two'),
        );
        return (
          idx >= 0 &&
          items.slice(idx + 1).some((i) => (i as { kind?: string }).kind === 'assistant')
        );
      },
      30_000,
    );

    // Oracles — what the browser renders: every sent message exactly once, in order,
    // each with an assistant answer before the next user turn.
    const items = await tb363Items(f.t1);
    const seq = items
      .map((i) => ({ kind: String((i as { kind?: string }).kind ?? ''), text: String((i as { text?: string }).text ?? '') }))
      .filter((i) => (i.kind === 'user' || i.kind === 'assistant') && !i.text.startsWith('TN-USABLE-SENTINEL'));
    const needles = ['queue the research', 'follow-up one', 'follow-up two'] as const;
    let cursor = -1;
    for (const needle of needles) {
      const hits = seq.filter((i) => i.kind === 'user' && i.text.includes(needle));
      assert.equal(hits.length, 1, `AC4: "${needle}" renders exactly once (no replay, no merge, no loss)`);
      const ui = seq.findIndex((i, idx) => idx > cursor && i.kind === 'user' && i.text.includes(needle));
      assert.ok(ui > cursor, `AC4: "${needle}" rendered after the previous turn`);
      const nextUser = seq.findIndex(
        (i, idx) => idx > ui && i.kind === 'user' && needles.some((n) => n !== needle && i.text.includes(n)),
      );
      const between = seq.slice(ui + 1, nextUser === -1 ? seq.length : nextUser);
      assert.ok(
        between.some((i) => i.kind === 'assistant'),
        `AC4: "${needle}" got an assistant answer before the next turn`,
      );
      cursor = ui;
    }
    // Notices: exactly one started + one needs_review (reason stated); no second start.
    assert.deepEqual(tb363Notices(items).map((n) => n.stage), ['started', 'needs_review'], 'AC4/AC1: no second start after the settle');
    const failure = tb363Notices(items).find((n) => n.stage === 'needs_review');
    assert.ok(failure && /upstream 500/.test(failure.text ?? ''), 'AC2: the failure notice states the reason');
    // Model: every user turn reached the model on its own (none starved or merged away),
    // and the settle wake ran beside them.
    for (const needle of [prompt, fu1, fu2]) {
      assert.ok(
        f.models.a.callLog.some((c) => c.blob.includes(needle)),
        `AC4: the "${needle.slice(0, 24)}…" turn reached the model`,
      );
    }
    assert.ok(f.models.a.callLog.some((c) => c.notice), 'AC4: the go-between wake ran');
    assert.ok(f.models.a.callLog.length >= 4, `AC4: four turns ran (prompt, fu1, wake, fu2), got ${f.models.a.callLog.length}`);
  });
});

test('TN-TEARDOWN'
, { timeout: 30_000 }, async (t) => {
  if (await skipIfIncompatible(t, 'TN-TEARDOWN')) {
    await bridgeReset();
    await tnTeardown();
    persistVerdicts();
    return;
  }
  const admin = new Redis(process.env.REDIS_URL as string, { maxRetriesPerRequest: 1 });
  admin.on('error', (err: unknown) => tnTrace('probe-numpat:error', { err: String(err) }));
  const numpat = async () => Number(await admin.call('PUBSUB', 'NUMPAT'));
  const clientCount = async () =>
    String(await admin.call('CLIENT', 'LIST'))
      .split('\n')
      .filter((line) => line.trim().length > 0).length;
  try {
    await bridgeReset();
    await stopRedisObserver();
    const baselineNumpat = await numpat();
    const baselineClients = await clientCount();
    const baselineHandlers = redisObserverAccounting();
    assert.equal(baselineHandlers.alive, false, 'observer down before the live interval');
    assert.equal(baselineHandlers.pmessageHandlers, 0, 'no live pmessage handler at baseline');

    await startRedisObserver();
    await bridgeStart();
    const midHandlers = redisObserverAccounting();
    assert.equal(midHandlers.alive, true, 'observer live during subscription');
    assert.ok(midHandlers.pmessageHandlers >= 1, 'live pmessage handler while subscribed');
    const midNumpat = await numpat();
    const midClients = await clientCount();
    assert.ok(midClients > baselineClients, `client count rose while live (mid=${midClients} baseline=${baselineClients})`);
    // NUMPAT counts unique patterns, not connections; record mid for the artifact.
    assert.ok(midNumpat >= baselineNumpat, `NUMPAT mid=${midNumpat} baseline=${baselineNumpat}`);

    await tnTeardown();
    persistVerdicts();
    const afterNumpat = await numpat();
    const afterClients = await clientCount();
    const afterHandlers = redisObserverAccounting();
    assert.equal(afterHandlers.alive, false, 'no live observer after teardown');
    assert.equal(afterHandlers.pmessageHandlers, 0, 'no live pmessage handler after teardown');
    assert.equal(afterNumpat, baselineNumpat, `NUMPAT returned to baseline (mid=${midNumpat} after=${afterNumpat} baseline=${baselineNumpat})`);
    assert.ok(afterClients <= baselineClients, `clients closed (after=${afterClients} baseline=${baselineClients} mid=${midClients})`);
    recordVerdict('TN-TEARDOWN', 'GREEN');
  } catch (err) {
    recordVerdict('TN-TEARDOWN', 'RED', err instanceof Error ? err.message : String(err));
    throw err;
  } finally {
    await admin.quit();
  }
});

