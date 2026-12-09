/**
 * PTTP-4: the done notice shows a short result and an expand link for THIS task.
 * Failed notices keep the friendly line, with the raw text only behind the toggle.
 */
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { initialAgentChatState, type AgentChatItem, type AgentChatState } from '../../lib/agui/client/chat-state';
import { chatItemsFromStoredMessages, type StoredThreadMessage } from '../../lib/agui/client/thread-history';
import { taskProgressSignalPayload } from '@tourbillon/mastra/concierge-signal';

type View = typeof import('./agent-chat');
let AgentChatView: View['AgentChatView'];

const SECRET = 'sk-test-abcdefghij';
const noop = () => {};

function viewProps(state: Partial<AgentChatState>) {
  return {
    phase: 'ready' as const,
    setupError: null,
    state: { ...initialAgentChatState, ...state },
    draft: '',
    onDraftChange: noop,
    onSend: noop,
    onSteer: noop,
    onStop: noop,
    onToolDecision: noop,
    onDismissError: noop,
  };
}

function storedNotice(taskId: string, detail: string): StoredThreadMessage {
  const payload = taskProgressSignalPayload({
    companyId: 'c',
    agentId: 'a',
    chatTaskId: taskId,
    runId: 'r',
    title: 'Ship the runbook',
    stage: 'done',
    status: 'succeeded',
    detail,
  });
  return {
    id: `msg-${taskId}`,
    role: 'signal',
    createdAt: '2026-01-01T00:00:00.000Z',
    content: {
      metadata: {
        signal: {
          tagName: 'task-progress',
          type: 'done',
          contents: payload.contents,
          attributes: payload.attributes,
        },
      },
    },
  } as StoredThreadMessage;
}

describe('agent-chat notice result render', () => {
  before(async () => {
    (globalThis as { React?: unknown }).React = React;
    ({ AgentChatView } = await import('./agent-chat'));
  });

  it('M13: each done notice expands the task it belongs to', () => {
    const items = chatItemsFromStoredMessages([
      storedNotice('task-a', 'RESULT-A'),
      storedNotice('task-b', 'RESULT-B'),
    ]);
    const html = renderToStaticMarkup(
      React.createElement(AgentChatView, viewProps({ items: items as AgentChatItem[] })),
    );
    assert.match(html, /Result: RESULT-A/);
    assert.match(html, /Result: RESULT-B/);
    assert.match(html, /data-notice-expand=""[^>]*data-task-id="task-a"/);
    assert.match(html, /data-notice-expand=""[^>]*data-task-id="task-b"/);
    const wakes = items.filter((item) => (item as { resultWake?: boolean }).resultWake);
    assert.equal(wakes.length, 2);
  });

  it('M2: a long result is not dumped into the transcript', () => {
    const items = chatItemsFromStoredMessages([storedNotice('task-long', 'Z'.repeat(4000))]);
    const html = renderToStaticMarkup(
      React.createElement(AgentChatView, viewProps({ items: items as AgentChatItem[] })),
    );
    assert.equal(html.includes('Z'.repeat(400)), false);
    assert.match(html, /data-notice-expand=""/);
  });

  it('M14: a failed notice shows a friendly line and hides the secret behind the toggle', () => {
    const payload = taskProgressSignalPayload({
      companyId: 'c',
      agentId: 'a',
      chatTaskId: 'task-f',
      runId: 'r',
      title: 'Ship the runbook',
      stage: 'failed',
      status: 'failed',
      detail: `worker died ${SECRET}. Tell the human it failed; do NOT present it as a question.`,
    });
    const item: AgentChatItem = {
      kind: 'notice',
      id: 'n-fail',
      noticeKind: 'task-progress',
      stage: 'failed',
      text: payload.contents,
      technical: payload.metadata?.technical ?? payload.technical,
      taskId: 'task-f',
      detailsOpen: true,
    };
    const html = renderToStaticMarkup(
      React.createElement(AgentChatView, viewProps({ items: [item] })),
    );
    assert.match(html, /FAILED/);
    assert.equal(html.includes(SECRET), false);
    const visible = html.replace(/<[^>]*data-error-details(?!-toggle)[^>]*>[\s\S]*?<\/[^>]+>/g, '');
    assert.equal(visible.includes('Tell the human'), false);
    assert.equal(visible.includes('do NOT present'), false);
    assert.match(html, /data-error-details/);
    assert.match(html, /\[redacted\]/);
  });
  // ─── TB-384-FIX2 partial E: "Show full result" really expands ────────────────────────
  const doneNotice = (id: string, taskId: string): Extract<AgentChatItem, { kind: 'notice' }> => ({
    kind: 'notice',
    id,
    noticeKind: 'task-progress',
    stage: 'done',
    text: `Background task done: \"${id}\"`,
    taskId,
  });

  it('E1: resultExpansion renders the stored (capped, redacted) text for THIS task only', () => {
    const expanded: AgentChatItem = {
      ...doneNotice('na', 'task-a'),
      resultExpansion: { loading: false, text: 'FULL-CAPPED RESULT [redacted] tail' },
    };
    const html = renderToStaticMarkup(
      React.createElement(AgentChatView, viewProps({ items: [expanded, doneNotice('nb', 'task-b')] })),
    );
    const rows = html.match(/data-full-result=""/g) ?? [];
    assert.equal(rows.length, 1, 'exactly one expansion row — never on the sibling notice');
    assert.match(html, /data-full-result=""[^>]*data-task-id="task-a"|data-task-id="task-a"[^>]*data-full-result=""/);
    assert.ok(html.includes('FULL-CAPPED RESULT [redacted] tail'));
    assert.equal(html.includes('FULL-CAPPED RESULT [redacted] tail" data-task-id="task-b'), false);
  });

  it('E2: loading and error expansion states render distinctly', () => {
    const loading: AgentChatItem = { ...doneNotice('na', 'task-a'), resultExpansion: { loading: true, text: null } };
    const errHtml = renderToStaticMarkup(
      React.createElement(AgentChatView, viewProps({ items: [{ ...doneNotice('na', 'task-a'), resultExpansion: { loading: false, text: null, error: true } }] })),
    );
    assert.ok((renderToStaticMarkup(React.createElement(AgentChatView, viewProps({ items: [loading] }))).includes('Loading result…')));
    assert.ok(errHtml.includes('Could not load the result.'));
  });

  // ─── AC3 / AC3 guard (TB-384 Partial A port, Test seed M15) ─────────────────────────
  // Seeded helpers verbatim (TASK/ev/storedRow/render/withoutDetails/DIRECTIVES); the
  // head's viewProps replaces the seed's props(), and storedRow carries BOTH the seed
  // parts/attrs shape and contents so either parser path reads it.
  const TASK = 'task-369';
  const ev = {
    companyId: 'company-1',
    agentId: 'agent-1',
    chatTaskId: TASK,
    runId: 'run-369',
    title: 'Search AI news and summarize in 5 lines',
  };

  /** Verbatim real Mastra 1.81 accepted-signal row shape, filled from the REAL payload builder. */
  function storedRow(id: string, stage: 'done' | 'failed' | 'waiting_on_user', detail?: string): StoredThreadMessage {
    const p = taskProgressSignalPayload({ ...ev, stage, status: stage === 'failed' ? 'failed' : 'succeeded', detail });
    return {
      id,
      role: 'signal',
      content: {
        format: 2,
        parts: [{ type: 'text', text: p.contents }],
        metadata: { signal: { id, type: 'reactive', tagName: p.tagName, attributes: p.attributes, contents: p.contents } },
      },
      type: p.tagName,
    } as unknown as StoredThreadMessage;
  }

  function render(rows: StoredThreadMessage[]): string {
    const items = chatItemsFromStoredMessages(rows);
    return renderToStaticMarkup(React.createElement(AgentChatView, viewProps({ items: items as AgentChatItem[] })));
  }

  const withoutDetails = (html: string) => html.replace(/<details[\s\S]*?<\/details>/g, '');

  const RAW_ERR = 'Error: connect ECONNREFUSED at TCPConnectWrap.afterConnect [as oncomplete] (node:net:1595:16) exit 137';
  const DIRECTIVES = [/Tell the human/i, /do NOT present/i, /offer a retry \(resume re-queues it\)/i];

  it('AC3 (M15): model-facing directives are never shown to the human on a failed notice', () => {
    const html = render([storedRow('n-fail2', 'failed', RAW_ERR)]);
    // The raw failure line must still be behind the toggle (the toggle exists, the
    // directive text is stripped from the visible part by the redaction path).
    for (const re of DIRECTIVES) assert.ok(!re.test(withoutDetails(html)), `rendered notice must not show model directive ${re}`);
  });

  it('AC3 guard: the needs-input notice still shows the exact question and "reply here"', () => {
    const ask = 'Which region should I cover, EU or US?';
    const html = render([storedRow('n-ask', 'waiting_on_user', ask)]);
    assert.ok(html.includes(ask), 'exact question visible');
    assert.ok(/reply here/i.test(withoutDetails(html)), 'tells the human how to answer');
  });
});

