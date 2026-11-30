/**
 * PTTP-4 (#369): the chat shows "Checking results…" while a task-completion wake
 * is in flight, and clears it when the reply lands, on error, or on timeout.
 */
import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { act } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { taskProgressSignalPayload } from '@tourbillon/mastra/concierge-signal';
import { initialAgentChatState, type AgentChatItem, type AgentChatState } from '../agui/client/chat-state';
import { bootLinkedom } from '../../components/assistant/linkedom-test-dom';
import {
  TASK_RESULT_BUSY_LABEL,
  TASK_RESULT_BUSY_TIMEOUT_MS,
  taskResultBusyRow,
  useTaskResultBusy,
  type TaskResultBusyItem,
} from './task-result-busy';

const AT = '2026-01-01T00:00:00.000Z';
const AT_MS = Date.parse(AT);

function notice(over: Partial<TaskResultBusyItem> = {}): TaskResultBusyItem {
  return {
    kind: 'notice',
    id: 'n1',
    stage: 'done',
    text: 'Background task done: "Ship the runbook". Result: the summary',
    at: AT,
    ...over,
  };
}

const noop = () => {};
function viewProps(state: Partial<AgentChatState>, resultBusy?: { label: string } | null) {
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
    resultBusy,
  };
}

describe('PTTP-4: task-result busy row', () => {
  it('shows while the result notice has no later assistant reply', () => {
    const row = taskResultBusyRow([notice()], { now: AT_MS + 1_000 });
    assert.ok(row);
    assert.equal(row.label, TASK_RESULT_BUSY_LABEL);
    assert.equal(row.noticeId, 'n1');
    assert.equal(row.clearsAt, AT_MS + TASK_RESULT_BUSY_TIMEOUT_MS);
  });

  it('stays visible one millisecond before the timeout and clears at the timeout', () => {
    const before = taskResultBusyRow([notice()], { now: AT_MS + TASK_RESULT_BUSY_TIMEOUT_MS - 1 });
    assert.ok(before);
    const at = taskResultBusyRow([notice()], { now: AT_MS + TASK_RESULT_BUSY_TIMEOUT_MS });
    assert.equal(at, null);
  });

  it('clears when an assistant reply lands after the notice', () => {
    const items: TaskResultBusyItem[] = [
      notice(),
      { kind: 'assistant', id: 'a1', text: 'Done — here is the summary.' },
    ];
    assert.equal(taskResultBusyRow(items, { now: AT_MS + 1_000 }), null);
  });

  it('clears on a chat error and ignores a title-only done line', () => {
    assert.equal(taskResultBusyRow([notice()], { now: AT_MS + 1_000, hasError: true }), null);
    const titleOnly = notice({ text: 'Background task done: "Ship the runbook".' });
    assert.equal(taskResultBusyRow([titleOnly], { now: AT_MS + 1_000 }), null);
  });

  it('a real done payload with a result is what the row keys on', () => {
    const payload = taskProgressSignalPayload({
      companyId: 'c',
      agentId: 'a',
      chatTaskId: 't',
      runId: 'r',
      title: 'Ship the runbook',
      stage: 'done',
      status: 'succeeded',
      detail: 'the summary',
    });
    const row = taskResultBusyRow(
      [{ kind: 'notice', id: 'n1', stage: 'done', text: payload.contents, at: AT }],
      { now: AT_MS + 1_000 },
    );
    assert.ok(row);
    assert.match(payload.contents, /Result: the summary/);
  });

  it('AgentChatView draws the busy row only when one is supplied', async () => {
    (globalThis as { React?: unknown }).React = React;
    const { AgentChatView } = await import('../../components/assistant/agent-chat');
    const shown = renderToStaticMarkup(
      React.createElement(AgentChatView, viewProps({}, { label: TASK_RESULT_BUSY_LABEL })),
    );
    assert.match(shown, /data-item="busy"/);
    assert.match(shown, /data-busy="task-result"/);
    assert.match(shown, /Checking results…/);
    const hidden = renderToStaticMarkup(React.createElement(AgentChatView, viewProps({})));
    assert.equal(hidden.includes('data-item="busy"'), false);
    assert.equal(hidden.includes('Checking results…'), false);
  });
});

describe('PTTP-4: the busy row clears itself when the timeout elapses', () => {
  let restore: (() => Promise<void>) | null = null;
  let root: { render: (node: React.ReactNode) => void; unmount: () => void } | null = null;

  before(async () => {
    const booted = await bootLinkedom();
    restore = booted.restore;
    mock.timers.enable({ apis: ['setTimeout', 'Date'], now: AT_MS });
    const { createRoot } = await import('react-dom/client');
    const host = booted.dom.document.getElementById('root');
    root = createRoot(host as unknown as HTMLElement);
  });

  after(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }
    mock.timers.reset();
    if (restore) await restore();
  });

  it('drops the row once the timeout fires, with no new message', async () => {
    function Probe() {
      const row = useTaskResultBusy([notice()], false);
      return React.createElement('p', { 'data-busy': row ? 'on' : 'off' }, row?.label ?? '');
    }
    await act(async () => {
      root?.render(React.createElement(Probe));
    });
    const host = document.getElementById('root');
    assert.equal(host?.querySelector('[data-busy="on"]')?.textContent, TASK_RESULT_BUSY_LABEL);
    await act(async () => {
      mock.timers.tick(TASK_RESULT_BUSY_TIMEOUT_MS - 1);
    });
    assert.equal(host?.querySelector('[data-busy="on"]')?.textContent, TASK_RESULT_BUSY_LABEL);
    await act(async () => {
      mock.timers.tick(1);
    });
    assert.equal(host?.querySelector('[data-busy="off"]')?.textContent, '');
  });
});
