/**
 * #373: keystroke-to-commit on a 200-message thread.
 *
 * Method: linkedom + React createRoot. After the thread is mounted, each sample sets the
 * textarea value through the DOM prototype and dispatches a bubbling `input` (the same path
 * React's onChange uses). `performance.now()` wraps that dispatch. React commits the composer
 * update before `dispatchEvent` returns, so the sample is keystroke-to-commit and does not
 * include a later test-renderer flush. Five warm-up keystrokes are discarded. p95 is the
 * nearest-rank percentile of the remaining samples.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { act } from 'react';
import { initialAgentChatState, type AgentChatItem, type AgentChatState } from '../../lib/agui/client/chat-state';
import { bootLinkedom, type LinkedomWindow } from './linkedom-test-dom';

type Chat = typeof import('./agent-chat');

const MESSAGES = 200;
const WARMUP = 5;
const SAMPLES = 40;
const P95_BUDGET_MS = 16;

function thread(): AgentChatState {
  const items: AgentChatItem[] = [];
  for (let i = 0; i < MESSAGES; i++) {
    items.push(
      i % 2 === 0
        ? { kind: 'user', id: `u${i}`, text: `Note ${i}`, mode: 'run', delivery: 'delivered' }
        : { kind: 'assistant', id: `a${i}`, text: `Hello **${i}**`, streaming: false },
    );
  }
  return { ...initialAgentChatState, items };
}

function percentile(sorted: number[], p: number): number {
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index]!;
}

describe('#373 keystroke latency on a 200-message thread', () => {
  let dom: LinkedomWindow;
  let createRoot: Awaited<ReturnType<typeof bootLinkedom>>['createRoot'];
  let host: HTMLElement;
  let restoreDom: () => Promise<void> = async () => {};
  let root: ReturnType<Awaited<ReturnType<typeof bootLinkedom>>['createRoot']> | null = null;
  let restoreSeam: () => void = () => {};
  let AgentChat: Chat['AgentChat'];

  before(async () => {
    (globalThis as { React?: unknown }).React = React;
    const booted = await bootLinkedom();
    dom = booted.dom;
    createRoot = booted.createRoot;
    host = booted.host;
    restoreDom = booted.restore;
    ({ AgentChat } = await import('./agent-chat'));
    const mod = await import('./agent-chat');
    const originals = { useAgentChat: mod.__test__.useAgentChat, useChatSendKeyMode: mod.__test__.useChatSendKeyMode };
    restoreSeam = () => Object.assign(mod.__test__, originals);
    const state = thread();
    mod.__test__.useAgentChat = () => ({
      phase: 'ready',
      // TB-364: the #364 chat contract carries the retry queue; these render tests never use it.
      retry: () => undefined,
      discard: () => undefined,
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
      expandTaskResult: () => undefined,
    });
    mod.__test__.useChatSendKeyMode = () => ['enter_sends', () => {}];
  });

  after(async () => {
    if (root) {
      const current = root;
      root = null;
      await act(async () => {
        current.unmount();
      });
    }
    restoreSeam();
    await restoreDom();
  });

  it(`keystroke-to-commit p95 is at most ${P95_BUDGET_MS} ms`, async () => {
    root = createRoot(host);
    await act(async () => {
      root!.render(React.createElement(AgentChat, { agentId: 'agent-1', agentKey: 'ada' }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    const textarea = dom.document.querySelector('[aria-label="Message"]') as HTMLTextAreaElement | null;
    assert.ok(textarea, 'the composer textarea is mounted');
    const setValue = Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, 'value')?.set;
    assert.equal(typeof setValue, 'function');
    assert.equal(dom.document.querySelectorAll('[data-item]').length, MESSAGES);

    const sample = (n: number): number => {
      const next = `k${n}`;
      const t0 = performance.now();
      setValue!.call(textarea, next);
      textarea!.dispatchEvent(new dom.Event('input', { bubbles: true }));
      return performance.now() - t0;
    };

    for (let i = 0; i < WARMUP; i++) sample(i);
    const samples: number[] = [];
    for (let i = 0; i < SAMPLES; i++) samples.push(sample(WARMUP + i));
    assert.equal(textarea!.value, `k${WARMUP + SAMPLES - 1}`, 'the last keystroke committed into the composer');

    const sorted = [...samples].sort((a, b) => a - b);
    const p50 = percentile(sorted, 50);
    const p95 = percentile(sorted, 95);
    const max = sorted[sorted.length - 1]!;
    console.log(
      `#373 keystroke-to-commit messages=${MESSAGES} samples=${SAMPLES} warmup=${WARMUP} p50=${p50.toFixed(3)}ms p95=${p95.toFixed(3)}ms max=${max.toFixed(3)}ms`,
    );
    assert.ok(p95 <= P95_BUDGET_MS, `p95 ${p95.toFixed(3)} ms exceeds ${P95_BUDGET_MS} ms`);
  });
});
