/**
 * #373: typing in the assistant composer must not re-render the transcript.
 *
 * Two layers:
 * - AgentChatView keeps the message list in a memoised child. A parent that still holds `draft`
 *   (the old shape) re-renders the view, and the transcript / rows / markdown do not.
 * - AgentChat keeps the draft inside the composer. A keystroke does not re-render AgentChat or
 *   the transcript at all.
 *
 * Counts come from an explicit render probe (no global counter — the harness runs files together).
 * Globals installed for linkedom are removed afterwards so a later file in this process still sees
 * a window-less server.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { act } from 'react';
import { parseHTML } from 'linkedom';
import { initialAgentChatState, type AgentChatItem, type AgentChatState } from '../../lib/agui/client/chat-state';
import type { AssistantRenderProbe } from './agent-chat';

type View = typeof import('./agent-chat');

interface Counts {
  agent: number;
  transcript: number;
  item: number;
  markdown: number;
}

function counts(): Counts {
  return { agent: 0, transcript: 0, item: 0, markdown: 0 };
}

function probeFor(c: Counts): AssistantRenderProbe {
  return {
    agent: () => {
      c.agent += 1;
    },
    transcript: () => {
      c.transcript += 1;
    },
    item: () => {
      c.item += 1;
    },
    markdown: () => {
      c.markdown += 1;
    },
  };
}

const user: AgentChatItem = { kind: 'user', id: 'u1', text: 'Hi there', mode: 'run', delivery: 'delivered' };
const reply: Extract<AgentChatItem, { kind: 'assistant' }> = {
  kind: 'assistant',
  id: 'a1',
  text: 'Hello **there**',
  streaming: false,
};
const second: Extract<AgentChatItem, { kind: 'assistant' }> = {
  kind: 'assistant',
  id: 'a2',
  text: 'Second line',
  streaming: false,
};
const noop = () => {};

function readyState(items: AgentChatItem[]): AgentChatState {
  return { ...initialAgentChatState, items };
}

const GLOBAL_KEYS = [
  'window',
  'document',
  'HTMLElement',
  'Element',
  'Node',
  'Document',
  'HTMLTextAreaElement',
  'MutationObserver',
  'getComputedStyle',
  'requestAnimationFrame',
  'cancelAnimationFrame',
] as const;

/** linkedom's window carries the DOM constructors the browser exposes as globals. */
interface LinkedomWindow extends Window {
  HTMLElement: typeof HTMLElement;
  Element: typeof Element;
  Node: typeof Node;
  Document: typeof Document;
  HTMLTextAreaElement: typeof HTMLTextAreaElement;
  MutationObserver: typeof MutationObserver;
  Event: typeof Event;
}

type ReactRoot = ReturnType<typeof import('react-dom/client').createRoot>;

describe('#373 typing does not re-render the transcript', () => {
  const previous: Record<string, unknown> = {};
  let dom: LinkedomWindow;
  let createRoot: typeof import('react-dom/client').createRoot;
  let root: ReactRoot | null = null;
  let host: HTMLElement;
  let AgentChatView: View['AgentChatView'];
  let AgentChat: View['AgentChat'];
  let restoreSeam: () => void = () => {};

  before(async () => {
    (globalThis as { React?: unknown }).React = React;
    const parsed = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    dom = parsed.window as unknown as LinkedomWindow;
    const g = globalThis as Record<string, unknown>;
    for (const key of GLOBAL_KEYS) previous[key] = g[key];
    g.window = dom;
    g.document = dom.document;
    g.HTMLElement = dom.HTMLElement;
    g.Element = dom.Element;
    g.Node = dom.Node;
    g.Document = dom.Document;
    g.HTMLTextAreaElement = dom.HTMLTextAreaElement;
    g.MutationObserver = dom.MutationObserver;
    // react-dom decides onChange support (`isInputEventSupported`) once, at import, from `oninput`.
    if (!('oninput' in dom.document)) (dom.document as unknown as { oninput: null }).oninput = null;
    const style = { getPropertyValue: () => '' };
    g.getComputedStyle = () => style;
    const raf = (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number;
    g.requestAnimationFrame = raf;
    g.cancelAnimationFrame = (id: number) => clearTimeout(id);
    dom.requestAnimationFrame = raf;
    dom.cancelAnimationFrame = (id: number) => clearTimeout(id);
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    host = dom.document.getElementById('root') as unknown as HTMLElement;
    // react-dom reads `window` while the module loads. Import it only after the DOM globals exist.
    ({ createRoot } = await import('react-dom/client'));
    ({ AgentChatView, AgentChat } = await import('./agent-chat'));
    const mod = await import('./agent-chat');
    const originals = { useAgentChat: mod.__test__.useAgentChat, useChatSendKeyMode: mod.__test__.useChatSendKeyMode };
    restoreSeam = () => Object.assign(mod.__test__, originals);
  });

  after(async () => {
    const current = root;
    root = null;
    if (current) {
      await act(async () => {
        current.unmount();
      });
    }
    restoreSeam();
    // Menu / scroll effects schedule timeouts. Let them finish before `window` goes away.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const g = globalThis as Record<string, unknown>;
    for (const key of GLOBAL_KEYS) {
      if (previous[key] === undefined) delete g[key];
      else g[key] = previous[key];
    }
    delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
  });

  async function mount(node: React.ReactElement) {
    root?.unmount();
    root = createRoot(host);
    await act(async () => {
      root!.render(node);
    });
  }

  it('a draft update in the parent does not re-render transcript rows or markdown', async () => {
    const seen = counts();
    const probe = probeFor(seen);
    function Harness() {
      const [draft, setDraft] = React.useState('');
      const [text, setText] = React.useState(reply.text);
      const state = React.useMemo(() => readyState([user, { ...reply, text }, second]), [text]);
      return React.createElement(
        React.Fragment,
        null,
        React.createElement('button', { type: 'button', 'aria-label': 'type', onClick: () => setDraft((d) => d + 'a') }),
        React.createElement('button', { type: 'button', 'aria-label': 'edit-reply', onClick: () => setText((t) => `${t}!`) }),
        React.createElement(AgentChatView, {
          phase: 'ready',
          setupError: null,
          state,
          draft,
          onDraftChange: setDraft,
          onSend: noop,
          onSteer: noop,
          onStop: noop,
          onToolDecision: noop,
          onDismissError: noop,
          renderProbe: probe,
        }),
      );
    }
    await mount(React.createElement(Harness));
    assert.equal(seen.transcript, 1);
    assert.equal(seen.item, 3);
    assert.equal(seen.markdown, 2, 'each assistant row parses markdown once');
    const afterMount = { ...seen };

    const type = dom.document.querySelector('[aria-label="type"]') as HTMLButtonElement;
    await act(async () => {
      type.click();
      type.click();
      type.click();
    });
    assert.equal((dom.document.querySelector('[aria-label="Message"]') as HTMLTextAreaElement).value, 'aaa');
    assert.deepEqual(seen, afterMount, 'three keystrokes re-render the composer only');

    const edit = dom.document.querySelector('[aria-label="edit-reply"]') as HTMLButtonElement;
    await act(async () => {
      edit.click();
    });
    assert.equal(seen.transcript, afterMount.transcript + 1, 'a changed row still renders the list once');
    assert.equal(seen.item, afterMount.item + 1, 'only the changed row renders');
    assert.equal(seen.markdown, afterMount.markdown + 1, 'only the changed message is re-parsed');
    assert.match(dom.document.body.innerHTML, /Hello <strong>there<\/strong>!/);
  });

  it('a new row object with the same text does not re-parse markdown', async () => {
    const seen = counts();
    const probe = probeFor(seen);
    function Harness() {
      const [generation, setGeneration] = React.useState(0);
      const state = React.useMemo(() => readyState([user, { ...reply }, second]), [generation]);
      return React.createElement(
        React.Fragment,
        null,
        React.createElement('button', {
          type: 'button',
          'aria-label': 'replace-same',
          onClick: () => setGeneration((n) => n + 1),
        }),
        React.createElement(AgentChatView, {
          phase: 'ready',
          setupError: null,
          state,
          draft: '',
          onDraftChange: noop,
          onSend: noop,
          onSteer: noop,
          onStop: noop,
          onToolDecision: noop,
          onDismissError: noop,
          renderProbe: probe,
        }),
      );
    }
    await mount(React.createElement(Harness));
    assert.equal(seen.markdown, 2);
    const afterMount = { ...seen };
    const replace = dom.document.querySelector('[aria-label="replace-same"]') as HTMLButtonElement;
    await act(async () => {
      replace.click();
    });
    assert.equal(seen.transcript, afterMount.transcript + 1, 'the list renders for the new row object');
    assert.equal(seen.item, afterMount.item + 1, 'the replaced row renders');
    assert.equal(seen.markdown, afterMount.markdown, 'same text does not re-parse markdown');
    assert.match(dom.document.body.innerHTML, /Hello <strong>there<\/strong>/);
  });

  it('an edited notice renders a raw secret redacted', async () => {
    const secret = 'sk-test-ABCDEFGHIJKLMNOPQRSTUVWX';
    const clean = 'Background task FAILED: worker died.';
    function Harness() {
      const [text, setText] = React.useState(clean);
      const state = React.useMemo(
        () =>
          readyState([
            {
              kind: 'notice' as const,
              id: 'n1',
              noticeKind: 'task-progress' as const,
              stage: 'failed',
              text,
            },
          ]),
        [text],
      );
      return React.createElement(
        React.Fragment,
        null,
        React.createElement('button', {
          type: 'button',
          'aria-label': 'edit-notice',
          onClick: () => setText(`Background task FAILED: ${secret}`),
        }),
        React.createElement(AgentChatView, {
          phase: 'ready',
          setupError: null,
          state,
          draft: '',
          onDraftChange: noop,
          onSend: noop,
          onSteer: noop,
          onStop: noop,
          onToolDecision: noop,
          onDismissError: noop,
          renderProbe: probeFor(counts()),
        }),
      );
    }
    await mount(React.createElement(Harness));
    assert.match(dom.document.body.textContent ?? '', /worker died/);
    assert.equal((dom.document.body.textContent ?? '').includes(secret), false);
    const edit = dom.document.querySelector('[aria-label="edit-notice"]') as HTMLButtonElement;
    await act(async () => {
      edit.click();
    });
    const shown = dom.document.body.textContent ?? '';
    assert.equal(shown.includes(secret), false, 'the edited notice must not show the raw secret');
    assert.match(shown, /\[redacted\]/);
    assert.match(shown, /Background task FAILED:/);
  });

  it('the live composer owns the draft: a keystroke does not re-render AgentChat or the transcript', async () => {
    const seen = counts();
    const probe = probeFor(seen);
    const state = readyState([user, reply, second]);
    const mod = await import('./agent-chat');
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

    await mount(React.createElement(AgentChat, { agentId: 'agent-1', agentKey: 'ada', renderProbe: probe }));
    // Let effects (scroll, the menu's send-key store) settle before the keystroke measurement.
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.ok(seen.transcript >= 1 && seen.item >= 3 && seen.markdown >= 2);
    const settled = { ...seen };

    const textarea = dom.document.querySelector('[aria-label="Message"]') as HTMLTextAreaElement;
    assert.ok(textarea, 'the composer textarea is mounted');
    const setValue = Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, 'value')?.set;
    assert.equal(typeof setValue, 'function', 'textarea value is set through the DOM prototype, as React tracks it');
    await act(async () => {
      setValue!.call(textarea, 'h');
      textarea.dispatchEvent(new dom.Event('input', { bubbles: true }));
      setValue!.call(textarea, 'hi');
      textarea.dispatchEvent(new dom.Event('input', { bubbles: true }));
    });

    assert.equal(textarea.value, 'hi', 'the keystrokes landed in the composer');
    const send = [...dom.document.querySelectorAll('button')].find((b) => b.textContent === 'Send');
    assert.equal((send as HTMLButtonElement | undefined)?.disabled, false, 'the composer re-rendered enough to enable Send');
    assert.deepEqual(seen, settled, 'the transcript, its rows, and AgentChat did not re-render');
  });
});
