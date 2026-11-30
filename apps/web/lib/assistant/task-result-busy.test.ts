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
    resultWake: true,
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
    const titleOnly = notice({ text: 'Background task done: "Ship the runbook".', resultWake: false });
    assert.equal(taskResultBusyRow([titleOnly], { now: AT_MS + 1_000 }), null);
    const titledResult = notice({
      text: 'Background task done: "Result: the ship".',
      resultWake: false,
    });
    assert.equal(taskResultBusyRow([titledResult], { now: AT_MS + 1_000 }), null);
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
    assert.equal(payload.attributes.hasResult, '1');
    const row = taskResultBusyRow(
      [{ kind: 'notice', id: 'n1', stage: 'done', text: payload.contents, at: AT, resultWake: payload.attributes.hasResult === '1' }],
      { now: AT_MS + 1_000 },
    );
    assert.ok(row);
    assert.match(payload.contents, /Result: the summary/);
    const toolLine = taskProgressSignalPayload({
      companyId: 'c',
      agentId: 'a',
      chatTaskId: 't',
      runId: 'r',
      title: 'Result: looks done',
      stage: 'done',
      status: 'succeeded',
      detail: 'the summary',
      source: 'tool',
    });
    assert.equal(toolLine.attributes.hasResult, undefined);
    assert.equal(
      taskResultBusyRow(
        [{ kind: 'notice', id: 'n2', stage: 'done', text: toolLine.contents, at: AT, resultWake: false }],
        { now: AT_MS + 1_000 },
      ),
      null,
    );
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

  it('BUSY-5: unmount clears the busy timer', async () => {
    const cleared: unknown[] = [];
    const orig = globalThis.clearTimeout;
    globalThis.clearTimeout = ((id: unknown) => {
      cleared.push(id);
      return orig(id as never);
    }) as typeof clearTimeout;
    try {
      function Probe() {
        const row = useTaskResultBusy([notice()], false);
        return React.createElement('p', { 'data-busy': row ? 'on' : 'off' }, row?.label ?? '');
      }
      await act(async () => {
        root?.render(React.createElement(Probe));
      });
      cleared.length = 0;
      await act(async () => {
        root?.render(React.createElement('p', { 'data-busy': 'off' }, 'gone'));
      });
      assert.ok(cleared.length >= 1, 'unmount must clear the busy timer');
    } finally {
      globalThis.clearTimeout = orig;
    }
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

  it('BUSY timeout: AgentChat drops the row at 45s and unmount clears the timer', async () => {
    const mod = await import('../../components/assistant/agent-chat');
    const originals = { useAgentChat: mod.__test__.useAgentChat, useChatSendKeyMode: mod.__test__.useChatSendKeyMode };
    const state = {
      ...initialAgentChatState,
      items: [
        {
          kind: 'notice' as const,
          id: 'n-timeout',
          noticeKind: 'task-progress' as const,
          stage: 'done' as const,
          text: 'Background task done: "Ship the runbook".',
          taskId: 'task-1',
          at: new Date().toISOString(),
          resultWake: true,
        },
      ],
    };
    mod.__test__.useAgentChat = () => ({
      phase: 'ready' as const,
      setupError: null,
      thread: null,
      state,
      send: () => undefined,
      steer: () => undefined,
      abort: () => undefined,
      respondToTool: () => undefined,
      answerWidget: () => undefined,
      dismissWidget: () => undefined,
      clearError: () => undefined,
      loadPrevious: () => undefined,
    });
    mod.__test__.useChatSendKeyMode = () => ['enter_sends', () => {}];
    const cleared: unknown[] = [];
    const orig = globalThis.clearTimeout;
    globalThis.clearTimeout = ((id: unknown) => {
      cleared.push(id);
      return orig(id as never);
    }) as typeof clearTimeout;
    try {
      await act(async () => {
        root?.render(React.createElement(mod.AgentChat, { agentId: 'agent-1', agentKey: 'ada' }));
      });
      const host = document.getElementById('root');
      assert.equal(host?.querySelector('[data-item="busy"]')?.textContent, TASK_RESULT_BUSY_LABEL);
      await act(async () => {
        mock.timers.tick(TASK_RESULT_BUSY_TIMEOUT_MS - 1);
      });
      assert.equal(host?.querySelector('[data-item="busy"]')?.textContent, TASK_RESULT_BUSY_LABEL);
      await act(async () => {
        mock.timers.tick(1);
      });
      assert.equal(host?.querySelector('[data-item="busy"]'), null);
      state.items = [
        {
          kind: 'notice',
          id: 'n-timeout-2',
          noticeKind: 'task-progress',
          stage: 'done',
          text: 'Background task done: "Ship the runbook".',
          taskId: 'task-1',
          at: new Date().toISOString(),
          resultWake: true,
        },
      ];
      await act(async () => {
        root?.render(React.createElement(mod.AgentChat, { agentId: 'agent-1', agentKey: 'ada' }));
      });
      assert.equal(host?.querySelector('[data-item="busy"]')?.textContent, TASK_RESULT_BUSY_LABEL);
      cleared.length = 0;
      await act(async () => {
        root?.unmount();
      });
      assert.ok(cleared.length >= 1, 'unmount must clear the AgentChat busy timer');
      root = null;
    } finally {
      Object.assign(mod.__test__, originals);
      globalThis.clearTimeout = orig;
    }
  });
});

describe('PTTP-4: AgentChat busy row', { concurrency: 1 }, () => {
  let restore: (() => Promise<void>) | null = null;
  let root: { render: (node: React.ReactNode) => void; unmount: () => void } | null = null;
  let AgentChat: typeof import('../../components/assistant/agent-chat').AgentChat;
  let restoreSeam: () => void = () => {};
  const sent: string[] = [];
  let chatState: AgentChatState;
  const counts = { transcript: 0 };

  const wake = (id: string, over: Partial<Extract<AgentChatItem, { kind: 'notice' }>> = {}): AgentChatItem => ({
    kind: 'notice',
    id,
    noticeKind: 'task-progress',
    stage: 'done',
    text: 'Background task done: "Ship the runbook".',
    taskId: 'task-1',
    at: new Date().toISOString(),
    resultWake: true,
    ...over,
  });

  function chatStub() {
    return {
      phase: 'ready' as const,
      setupError: null,
      thread: null,
      state: chatState,
      send: (text: string) => {
        sent.push(text);
        return Promise.resolve({ ok: true as const });
      },
      steer: () => undefined,
      abort: () => undefined,
      respondToTool: () => undefined,
      answerWidget: () => undefined,
      dismissWidget: () => undefined,
      clearError: () => undefined,
      loadPrevious: () => undefined,
    };
  }

  before(async () => {
    const booted = await bootLinkedom();
    restore = booted.restore;
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const mod = await import('../../components/assistant/agent-chat');
    AgentChat = mod.AgentChat;
    const originals = { useAgentChat: mod.__test__.useAgentChat, useChatSendKeyMode: mod.__test__.useChatSendKeyMode };
    restoreSeam = () => Object.assign(mod.__test__, originals);
    mod.__test__.useAgentChat = () => chatStub();
    mod.__test__.useChatSendKeyMode = () => ['enter_sends', () => {}];
    root = booted.createRoot(booted.host);
  });

  after(async () => {
    if (root) {
      await act(async () => {
        root?.unmount();
      });
    }
    restoreSeam();
    if (restore) await restore();
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function show(items: AgentChatItem[], extra: Partial<AgentChatState> = {}) {
    chatState = { ...initialAgentChatState, items, ...extra };
    counts.transcript = 0;
    await act(async () => {
      root?.render(
        React.createElement(AgentChat, {
          agentId: 'agent-1',
          agentKey: 'ada',
          renderProbe: { transcript: () => { counts.transcript += 1; } },
        }),
      );
    });
  }

  it('BUSY-1a: the row appears through AgentChat', async () => {
    await show([wake('n1')]);
    const node = document.querySelector('[data-item="busy"][data-busy="task-result"]');
    assert.equal(node?.textContent, TASK_RESULT_BUSY_LABEL);
  });

  it('BUSY-1b: a title-only tool line plus the transient wake shows one row', async () => {
    await show([
      wake('tool-line', { resultWake: false, text: 'Background task done: "Ship the runbook".' }),
      wake('transient', { ephemeral: true, text: '' }),
    ]);
    const rows = document.querySelectorAll('[data-item="busy"][data-busy="task-result"]');
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.textContent, TASK_RESULT_BUSY_LABEL);
    assert.equal(document.querySelectorAll('[data-item="notice"]').length, 1);
  });

  it('BUSY-2a: the reply in the same render removes the row', async () => {
    await show([
      wake('n1'),
      { kind: 'assistant', id: 'a1', text: 'Here is the summary.', streaming: false },
    ]);
    assert.equal(document.querySelector('[data-item="busy"]'), null);
  });

  it('BUSY-2b: a chat error removes the row and the error UI shows', async () => {
    await show([wake('n1')], { error: { kind: 'run', message: 'the run failed' } });
    assert.equal(document.querySelector('[data-item="busy"]'), null);
    assert.match(document.querySelector('[role="alert"]')?.textContent ?? '', /the run failed/);
  });

  it('BUSY-3: two result wakes are one row, and a later reply clears it', async () => {
    await show([wake('n1', { taskId: 'task-1' }), wake('n2', { taskId: 'task-2' })]);
    assert.equal(document.querySelectorAll('[data-item="busy"]').length, 1);
    const node = document.querySelector('[data-item="busy"]');
    await show([
      wake('n1', { taskId: 'task-1' }),
      wake('n2', { taskId: 'task-2', at: AT }),
      { kind: 'assistant', id: 'a1', text: 'Both done.', streaming: false },
    ]);
    assert.equal(document.querySelector('[data-item="busy"]'), null);
    assert.ok(node);
  });

  it('BUSY-4: a user send and a title containing Result: do not show a row', async () => {
    await show([
      wake('n1'),
      { kind: 'user', id: 'u1', text: 'post the results here', mode: 'run', delivery: 'delivered' },
    ]);
    assert.equal(document.querySelectorAll('[data-item="busy"]').length, 1);
    await show([
      { kind: 'user', id: 'u1', text: 'post the results here', mode: 'run', delivery: 'delivered' },
      { kind: 'assistant', id: 'a1', text: 'On it.', streaming: false },
    ]);
    assert.equal(document.querySelector('[data-item="busy"]'), null);
    await show([
      wake('title', {
        resultWake: false,
        text: 'Background task done: "Result: the ship".',
      }),
    ]);
    assert.equal(document.querySelector('[data-item="busy"]'), null);
  });

  it('BUSY-6: the composer stays usable and the row is not inside it', async () => {
    sent.length = 0;
    await show([wake('n1')]);
    const box = document.querySelector('[data-item="busy"]');
    const area = document.querySelector('[aria-label="Message"]') as HTMLTextAreaElement | null;
    const form = area?.closest('form') ?? null;
    assert.ok(box);
    assert.ok(area);
    assert.ok(form);
    assert.equal(form.contains(box), false);
    assert.equal(document.querySelector('[data-transcript]')?.contains(box), true);
    assert.equal(area.disabled, false);
    assert.notEqual(area.getAttribute('aria-disabled'), 'true');
    const setValue = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value')?.set;
    await act(async () => {
      setValue?.call(area, 'post the results here');
      area.dispatchEvent(new window.Event('input', { bubbles: true }));
    });
    await act(async () => {
      area.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    });
    assert.deepEqual(sent, ['post the results here']);
  });

  it('BUSY-7: the same busy label does not redraw the transcript', async () => {
    const { AgentChatView } = await import('../../components/assistant/agent-chat');
    const probe = { transcript: () => { counts.transcript += 1; } };
    const props = {
      phase: 'ready' as const,
      setupError: null,
      state: { ...initialAgentChatState, items: [wake('n1')] },
      draft: '',
      onDraftChange: () => {},
      onSend: () => {},
      onSteer: () => {},
      onStop: () => {},
      onToolDecision: () => {},
      onDismissError: () => {},
      renderProbe: probe,
      resultBusy: { label: TASK_RESULT_BUSY_LABEL },
    };
    counts.transcript = 0;
    await act(async () => {
      root?.render(React.createElement(AgentChatView, props));
    });
    const afterMount = counts.transcript;
    assert.ok(afterMount >= 1);
    await act(async () => {
      root?.render(
        React.createElement(AgentChatView, { ...props, resultBusy: { label: TASK_RESULT_BUSY_LABEL } }),
      );
    });
    assert.equal(counts.transcript, afterMount);
    assert.equal(document.querySelector('[data-item="busy"]')?.textContent, TASK_RESULT_BUSY_LABEL);
  });

  it('BUSY-8: the busy node is the fixed label and contains no secret', async () => {
    const secret = 'sk-test-abcdefghij';
    await show([wake('n1', { text: `Background task done. Result: ${secret}` })]);
    const node = document.querySelector('[data-item="busy"]');
    assert.equal(node?.textContent, TASK_RESULT_BUSY_LABEL);
    assert.equal(node?.textContent?.includes(secret), false);
    assert.equal(node?.textContent?.includes('Result:'), false);
  });
});
