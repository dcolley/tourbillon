/**
 * TB-363 — task-progress NOTICES in the persisted transcript (contract §3 A1/A2/A5/A6/A8/A10/A4.3).
 *
 * Root cause R1 (base bdd1d970), CORRECTED per the real-PG probe (VERDICT MUST-2): the accepted
 * row Mastra 1.81 persists for a queueSignal'd task-progress signal is role 'signal' with a
 * plain TEXT part (the human line) plus `content.metadata.signal` ({id,type,tagName:'task-progress',
 * createdAt,acceptedAt,attributes}) and top-level `type: 'task-progress'` — NOT a data-signal
 * part. On base that row rendered as ONE fake right-aligned USER BUBBLE (userText reads text
 * parts, isUserTurn treats role 'signal' as a user turn); with the head's notice item added it
 * would show TWICE (bubble + notice). The fix renders such rows ONLY as the notice item.
 * #354's certification counted the persisted PG row, never the rendered items, which is why it
 * was green while the human saw nothing.
 *
 * The default `signalRow` fixture below is the VERBATIM real stored shape (captured from
 * PostgresStore in the TN cells); `legacySignalRow` keeps one data-signal case for older rows.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { chatItemsFromStoredMessages, type StoredThreadMessage } from './thread-history';
import type { AgentChatItem } from './chat-state';

type NoticeItem = Extract<AgentChatItem, { kind: 'notice' }>;

/** REAL Mastra 1.81 accepted-signal row: text part + content.metadata.signal + top-level type. */
const signalRow = (
  id: string,
  stage: string,
  over: { contents?: string; title?: string; taskId?: string; runId?: string; createdAt?: string } = {},
): StoredThreadMessage => ({
  id,
  role: 'signal',
  content: {
    format: 2,
    parts: [
      {
        type: 'text',
        text:
          over.contents ??
          (stage === 'done'
            ? `Background task done: "${over.title ?? 'Ship the runbook'}".`
            : `Background task ${stage} event`),
      },
    ],
    metadata: {
      signal: {
        id,
        type: 'reactive',
        tagName: 'task-progress',
        attributes: {
          taskId: over.taskId ?? 'task-1',
          runId: over.runId ?? 'run-1',
          stage,
          status: stage === 'failed' ? 'failed' : stage === 'started' ? 'running' : 'succeeded',
          ...(over.title ? { title: over.title } : {}),
        },
      },
    },
  },
  type: 'task-progress',
  ...(over.createdAt ? { createdAt: over.createdAt } : {}),
}) as StoredThreadMessage;

/** Older/alternate shape: the signal rides in a data-signal part (kept for regression cover). */
const legacySignalRow = (
  id: string,
  stage: string,
  over: { contents?: string; title?: string; taskId?: string; runId?: string; createdAt?: string } = {},
): StoredThreadMessage => ({
  id,
  role: 'signal',
  content: {
    format: 2,
    parts: [
      {
        type: 'data-signal',
        data: {
          tagName: 'task-progress',
          type: 'reactive',
          contents:
            over.contents ??
            (stage === 'done'
              ? `Background task done: "${over.title ?? 'Ship the runbook'}".`
              : `Background task ${stage} event`),
          attributes: {
            taskId: over.taskId ?? 'task-1',
            runId: over.runId ?? 'run-1',
            stage,
            status: stage === 'failed' ? 'failed' : stage === 'started' ? 'running' : 'succeeded',
            ...(over.title ? { title: over.title } : {}),
          },
        },
      },
    ],
  },
  ...(over.createdAt ? { createdAt: over.createdAt } : {}),
});

const notices = (items: AgentChatItem[]) => items.filter((i): i is NoticeItem => i.kind === 'notice');

describe('TB-363 task-progress notices in stored transcript', () => {
  it('A1: a stored task-progress done signal row renders exactly one visible notice item', () => {
    const items = chatItemsFromStoredMessages([
      signalRow('sig-done-1', 'done', { title: 'Ship the runbook' }),
    ]);
    const n = notices(items);
    assert.equal(n.length, 1, 'exactly one notice item for the stored signal row');
    assert.equal(n[0]!.stage, 'done');
    assert.equal(n[0]!.noticeKind, 'task-progress');
    assert.equal(n[0]!.taskId, 'task-1');
    assert.equal(n[0]!.runId, 'run-1');
    assert.match(n[0]!.text, /done/i);
    assert.match(n[0]!.text, /Ship the runbook/, 'the notice carries the task title');
    assert.ok(!items.some((i) => i.kind === 'user'), 'the task-progress row is NEVER rendered as a fake user bubble (would show the line twice)');
  });

  it('TB-389: a stored retrying notice renders as its own stage — never worded as a start', () => {
    const items = chatItemsFromStoredMessages([
      signalRow('sig-retry-1', 'retrying', {
        contents: 'Background task "Ship the runbook" is retrying after an unsuccessful attempt. Progress updates will follow.',
        title: 'Ship the runbook',
      }),
    ]);
    const n = notices(items);
    assert.equal(n.length, 1, 'exactly one notice item for the stored retrying row');
    assert.equal(n[0]!.stage, 'retrying');
    assert.match(n[0]!.text, /retrying/i);
    assert.equal(n[0]!.text.includes('started'), false, 'a retry is never worded as a start (#389 AC1)');
    assert.ok(!items.some((i) => i.kind === 'user'), 'the retry row is never a fake user bubble');
    // Fallback label (a legacy row with no contents): the reload path names the stage.
    const fallback = chatItemsFromStoredMessages([signalRow('sig-retry-2', 'retrying', { contents: '', title: 'Ship the runbook' })]);
    const fn = notices(fallback);
    assert.equal(fn.length, 1);
    assert.match(fn[0]!.text, /Task Retrying: "Ship the runbook"\./, 'the empty-contents fallback labels the stage');
  });

  it('A2: a needs-input notice keeps the full ask and says the human can reply here', () => {
    const ask = 'Pick vendor A or B by Friday, then I continue';
    const items = chatItemsFromStoredMessages([
      signalRow('sig-ask-1', 'waiting_on_user', {
        contents: `Background task "Vendor call" is waiting on the human: ${ask}. Ask them for exactly that; they can reply here, and the task resumes (status pending) when they answer.`,
        title: 'Vendor call',
      }),
    ]);
    const n = notices(items);
    assert.equal(n.length, 1);
    assert.equal(n[0]!.stage, 'waiting_on_user');
    assert.ok(n[0]!.text.includes(ask), 'the full ask survives — never replaced by a generic "needs input"');
    assert.match(n[0]!.text, /reply here/, 'says how to answer (a reply in this thread resumes it)');
  });

  it('A5: a failed task gets a visible FAILED notice with the reason, distinct from needs-input', () => {
    const items = chatItemsFromStoredMessages([
      signalRow('sig-fail-1', 'failed', {
        contents: 'Background task "Nightly sync" FAILED: worker died (exit 137). Report the failure; do NOT present it as waiting on their input.',
        title: 'Nightly sync',
      }),
    ]);
    const n = notices(items);
    assert.equal(n.length, 1);
    assert.equal(n[0]!.stage, 'failed', 'failed stage survives parse (never collapsed to waiting_on_user)');
    assert.match(n[0]!.text, /FAILED/i);
    assert.match(n[0]!.text, /worker died \(exit 137\)/, 'the reason (detail) is in the notice');
  });

  it('A6: notices are their own item kind — a low-detail filter hiding tool+reasoning still shows all four stages', () => {
    const items = chatItemsFromStoredMessages([
      signalRow('s1', 'started'),
      signalRow('s2', 'waiting_on_user', { contents: 'Background task "T" is waiting on the human: which color?. they can reply here' }),
      signalRow('s3', 'needs_review', { contents: 'Background task "T" needs another look.' }),
      signalRow('s4', 'done', { contents: 'Background task done: "T".' }),
      // Interleave real tool + reasoning items so the reference filter has something to hide.
      {
        id: 'a1',
        role: 'assistant',
        content: {
          format: 2,
          parts: [
            { type: 'reasoning', reasoning: '', details: [{ type: 'text', text: 'think' }] },
            { type: 'tool-invocation', toolInvocation: { state: 'result', toolCallId: 'c1', toolName: 'search', args: {}, result: 'ok' } },
          ],
        },
      } as unknown as StoredThreadMessage,
    ]);
    for (const kind of ['started', 'waiting_on_user', 'needs_review', 'done']) {
      assert.ok(notices(items).some((i) => i.stage === kind), `notice for stage ${kind} exists`);
    }
    const lowDetail = items.filter((i) => i.kind !== 'tool' && i.kind !== 'reasoning');
    assert.equal(notices(lowDetail).length, 4, 'the reference low-detail filter (hide tool+reasoning) still shows every notice');
    assert.ok(notices(items).every((i) => typeof i.stage === 'string'), 'each notice carries its stage');
  });

  it('A8: started → needs-input → done render in that order, including same-millisecond events', () => {
    const at = '2026-11-25T09:00:00.000Z';
    // Adversarial ids: chronologically later rows sort EARLIER lexicographically (real Mastra
    // ids are content-hashed, not monotonic), so an id-sorted render is observable here.
    const items = chatItemsFromStoredMessages([
      signalRow('zz-1', 'started', { createdAt: at }),
      signalRow('yy-2', 'waiting_on_user', { contents: 'waiting: which env? reply here', createdAt: at }),
      signalRow('aa-3', 'done', { createdAt: at }),
    ]);
    assert.deepEqual(
      notices(items).map((i) => i.stage),
      ['started', 'waiting_on_user', 'done'],
      'stored order is display order; same-ms events do not reorder',
    );
  });

  it('A4.3: the same signal row arriving twice (reload merged with live) yields ONE notice item', () => {
    const row = signalRow('sig-dup', 'done');
    const items = chatItemsFromStoredMessages([row, JSON.parse(JSON.stringify(row))]);
    assert.equal(notices(items).length, 1, 'keyed by stored message id, never append');
  });

  it('A10: root cause R1 — a stored task-progress signal row must render as the notice, never a fake user turn', () => {
    const items = chatItemsFromStoredMessages([signalRow('sig-r1', 'done')]);
    assert.ok(
      items.length >= 1,
      'ROOT CAUSE R1 (apps/web/lib/agui/client/thread-history.ts userText/role-signal path): stored task-progress signal row (text part + metadata.signal) rendered 0 chat items',
    );
    assert.equal(notices(items).length, 1, 'the item is a notice rendered FROM the signal itself, not a model reply');
    assert.equal(items.filter((i) => i.kind === 'user').length, 0, 'ROOT CAUSE R1: the real shape rendered as ONE fake right-aligned user bubble on base');
  });

  it('A9: the REAL Mastra 1.81 stored shape (text part + content.metadata.signal + top-level type) renders exactly one notice, no user item', () => {
    // Verbatim shape of an accepted signal row read back from PostgresStore in the TN cells
    // (tnFreshMessages probe, 25 Nov): the human line is the TEXT part; attributes/stage live on
    // content.metadata.signal; the row carries top-level type 'task-progress'. This is what the
    // default signalRow fixture builds — the case is kept verbatim as well for the record.
    const row = {
      id: 'sig-eb21d4c6',
      role: 'signal',
      content: {
        format: 2,
        parts: [{ type: 'text', text: 'Background task done: "Ship the runbook".', createdAt: 1795617080022 }],
        metadata: {
          signal: {
            id: 'sig-eb21d4c6',
            type: 'reactive',
            tagName: 'task-progress',
            createdAt: '2026-11-25T14:31:20.021Z',
            acceptedAt: '2026-11-25T14:31:19.988Z',
            attributes: { taskId: 'task-1', runId: 'run-1', stage: 'done', status: 'succeeded' },
          },
        },
      },
      createdAt: '2026-11-25T14:31:20.021Z',
      threadId: 't1',
      resourceId: 'company-1:chat:free',
      type: 'task-progress',
    };
    const items = chatItemsFromStoredMessages([row as unknown as StoredThreadMessage]);
    const n = notices(items);
    assert.equal(n.length, 1);
    assert.equal(items.filter((i) => i.kind === 'user').length, 0, 'no fake user bubble alongside the notice (MUST-2 double render)');
    assert.equal(n[0]!.stage, 'done');
    assert.equal(n[0]!.taskId, 'task-1');
    assert.match(n[0]!.text, /Background task done: "Ship the runbook"\./, 'the text part is the visible notice');
  });

  it('A9-legacy: the older data-signal part shape still renders one notice and no user item', () => {
    const items = chatItemsFromStoredMessages([legacySignalRow('sig-legacy-1', 'waiting_on_user', { contents: 'Background task "T" is waiting on the human: which branch? reply here' })]);
    const n = notices(items);
    assert.equal(n.length, 1);
    assert.equal(n[0]!.stage, 'waiting_on_user');
    assert.equal(items.filter((i) => i.kind === 'user').length, 0);
  });

  it('S1: a waiting_on_user notice is superseded once the same task moves on (later started/done), while a lone ask stays', () => {
    // ask -> human answered -> task progressed: the ask is no longer the current ask.
    const resolved = notices(chatItemsFromStoredMessages([
      signalRow('sig-s1-ask', 'waiting_on_user', { contents: 'Background task "T" is waiting on the human: which branch? reply here' }),
      signalRow('sig-s1-start', 'started', { title: 'T' }),
      signalRow('sig-s1-done', 'done', { title: 'T' }),
    ]));
    assert.deepEqual(resolved.map((n) => n.stage), ['started', 'done'], 'superseded ask is not presented as current');

    // Re-ask pattern: the ask AFTER the progress is still current and must survive.
    const reask = notices(chatItemsFromStoredMessages([
      signalRow('sig-s1-a1', 'waiting_on_user', { contents: 'Background task "T" is waiting on the human: first?' }),
      signalRow('sig-s1-b', 'started', { title: 'T' }),
      signalRow('sig-s1-a2', 'waiting_on_user', { contents: 'Background task "T" is waiting on the human: second?' }),
    ]));
    assert.deepEqual(reask.map((n) => n.stage), ['started', 'waiting_on_user'], 'the live ask after progress stays visible');
    assert.match(reask[1]!.text, /second\?/, 'the current ask is the LATEST one');

    // Control: a task that never progressed keeps its ask (M17 mutant that resolves
    // unconditionally, or never resolves, fails one of these three cases).
    const lone = notices(chatItemsFromStoredMessages([
      signalRow('sig-s1-lone', 'waiting_on_user', { contents: 'Background task "T" is waiting on the human: still here?' }),
    ]));
    assert.equal(lone.length, 1);
    assert.equal(lone[0]!.stage, 'waiting_on_user');

    // Different taskIds never supersede each other.
    const other = notices(chatItemsFromStoredMessages([
      signalRow('sig-s1-x', 'waiting_on_user', { taskId: 'task-x', contents: 'Background task "X" is waiting on the human: a? reply here' }),
      signalRow('sig-s1-y', 'done', { taskId: 'task-y', title: 'Y' }),
    ]));
    assert.deepEqual(other.map((n) => n.stage), ['waiting_on_user', 'done'], 'supersede is per-task');
  });
});
/* TB-370-FIX3 (gate d893892 MUST-3 / MUST-5): the HISTORY layer must redact on its own —
 * a raw copy at chatItemsFromStoredMessages stays invisible to view-layer re-redaction, so
 * M66 (tb364UserItem copying marker.technical without classifySendError) and M70
 * (taskProgressNoticeItem dropping redactErrorText/stripNoticeDirectives) need cells that
 * assert on the CONSTRUCTED items, not the rendered HTML. Fixtures synthetic.
 */
const SK_HIST = "sk" + "-hist9F2aB7cD1eF3aB6c";
const SK_HIST_BODY = "hist9F2aB7cD1eF3aB6c";

describe("TB-364 history-layer redaction (gate MUST-3/MUST-5)", () => {
  it("M66/MUST-3: a stored failed marker with a raw sk- technical constructs a clean item.failure.technical", () => {
    const technical = "upstream provider said: key " + SK_HIST + " rejected (status 503)";
    assert.ok(technical.includes(SK_HIST_BODY), "fixture self-check: the row carries the secret");
    const row = {
      id: "u-m66-1",
      role: "user",
      content: {
        format: 2,
        parts: [{ type: "text", text: "deploy the runbook please" }],
        metadata: {
          tb364Key: "key-m66-1",
          tb364State: "failed",
          tb364Category: "provider_unavailable",
          tb364Retryable: false,
          tb364Attempts: 1,
          tb364Technical: technical,
        },
      },
    } as unknown as StoredThreadMessage;
    const items = chatItemsFromStoredMessages([row]);
    const user = items.find((i) => i.kind === "user") as Extract<AgentChatItem, { kind: "user" }> | undefined;
    assert.ok(user, "user item constructed");
    assert.equal(user.delivery, "failed");
    assert.equal(user.clientMessageId, "key-m66-1");
    assert.ok(user.failure, "failure set from the marker");
    assert.equal(typeof user.failure.technical, "string");
    assert.ok(!user.failure.technical.includes(SK_HIST_BODY), "M66: raw secret survives the history layer; got: " + user.failure.technical);
    assert.ok(!/sk-[A-Za-z0-9]/.test(user.failure.technical), "M66: sk- shape survives; got: " + user.failure.technical);
    assert.equal(user.failure.fromServer, true);
    assert.ok(user.failure.friendly && user.failure.friendly.title.length > 0, "classified via classifySendError (friendly copy present)");
    assert.equal(user.attempts, 1, "A23: attempts read from the stored marker");
  });

  function m70LegacyRow(): StoredThreadMessage {
    const rawContents = 'Background task "Sync" FAILED: provider key ' + SK_HIST + ' rejected. Report the failure; do NOT present it as waiting on their input. Tell the human it failed.';
    assert.ok(rawContents.includes(SK_HIST_BODY) && /Tell the human/i.test(rawContents), "fixture self-check");
    return {
      id: "sig-m70-1",
      role: "signal",
      content: {
        format: 2,
        parts: [{ type: "text", text: rawContents }],
        metadata: {
          signal: {
            id: "sig-m70-1",
            type: "reactive",
            tagName: "task-progress",
            attributes: { taskId: "task-m70", runId: "run-m70", stage: "failed", status: "failed" },
          },
        },
      },
      type: "task-progress",
    } as unknown as StoredThreadMessage;
  }

  it("M70/MUST-5: chatItemsFromStoredMessages(legacyFailedRow) gives notice item.text with no secret and no directive", () => {
    const n = notices(chatItemsFromStoredMessages([m70LegacyRow()]));
    assert.equal(n.length, 1);
    assert.equal(n[0]!.stage, "failed");
    assert.ok(!n[0]!.text!.includes(SK_HIST_BODY), "M70: secret survives at the HISTORY layer; item.text=" + n[0]!.text);
    assert.ok(!/sk-[A-Za-z0-9]/.test(n[0]!.text!), "M70: sk- shape in item.text; got " + n[0]!.text);
    assert.ok(!/Tell the human/i.test(n[0]!.text!), "M70: model directive survives item.text; got " + n[0]!.text);
    assert.ok(/FAILED/i.test(n[0]!.text!), "the human-facing failure line still survives (M11)");
  });

  // TB-364 contract M71 (rev4 §5 line 354), own cell so the M71 kill has its own leaf:
  // the failed-notice item.technical is built at thread-history.ts via
  // redactErrorText(stripNoticeDirectives(...)). The view re-redacts on render
  // (A42/M64 site), so only a CONSTRUCTED-item assertion kills the M71 mutant.
  it("M71: constructed failed-notice item.technical is redacted and directive-free at the HISTORY layer", () => {
    const n = notices(chatItemsFromStoredMessages([m70LegacyRow()]));
    assert.equal(n.length, 1);
    assert.equal(typeof n[0]!.technical, "string", "failed notice carries item.technical");
    assert.ok(!n[0]!.technical!.includes(SK_HIST_BODY), "M71: raw secret survives at the HISTORY technical layer; got " + n[0]!.technical);
    assert.ok(!/sk-[A-Za-z0-9]/.test(n[0]!.technical!), "M71: sk- shape in constructed item.technical; got " + n[0]!.technical);
    assert.ok(!/Tell the human/i.test(n[0]!.technical!), "M71: model directive survives item.technical; got " + n[0]!.technical);
  });
});
