/**
 * #373: the live AgentChat composer (draft owned by IsolatedChatComposer), driven with DOM events.
 * Send-key, a refused send, and Clear chat must keep the behaviour the element-tree tests already pin.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { act } from 'react';
import { initialAgentChatState, type AgentChatState } from '../../lib/agui/client/chat-state';
import type { AgentChatResult } from '../../lib/agui/client/agent-chat-client';
import type { OpenInChatContext } from '@/lib/assistant/open-in-chat';
import { bootLinkedom, type LinkedomWindow } from './linkedom-test-dom';

type Chat = typeof import('./agent-chat');

const idle: AgentChatState = initialAgentChatState;
const context: OpenInChatContext = { contextType: 'issue', contextId: 'i-1', contextTitle: 'Ship' };

describe('#373 live AgentChat composer', () => {
  let dom: LinkedomWindow;
  let createRoot: Awaited<ReturnType<typeof bootLinkedom>>['createRoot'];
  let host: HTMLElement;
  let restoreDom: () => Promise<void> = async () => {};
  let root: ReturnType<Awaited<ReturnType<typeof bootLinkedom>>['createRoot']> | null = null;
  let AgentChat: Chat['AgentChat'];
  let restoreSeam: () => void = () => {};
  let restoreFetch: () => void = () => {};
  const sent: string[] = [];
  let sendResult: AgentChatResult = { ok: true };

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
    mod.__test__.useChatSendKeyMode = () => ['enter_sends', () => {}];
    mod.__test__.useAgentChat = () => ({
      phase: 'ready',
      // TB-364: the #364 chat contract carries the retry queue; these render tests never use it.
      retry: () => undefined,
      discard: () => undefined,
      setupError: null,
      thread: null,
      state: idle,
      send: (text: string) => {
        sent.push(text);
        return Promise.resolve(sendResult);
      },
      steer: () => undefined,
      abort: () => undefined,
      respondToTool: () => undefined,
      answerWidget: () => undefined,
      dismissWidget: () => undefined,
      clearError: () => undefined,
      loadPrevious: () => undefined,
      expandTaskResult: () => undefined,
    });
    const previousFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/threads') && init?.method === 'POST') {
        return new Response(JSON.stringify({ thread: { id: 'thread-cleared' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;
    restoreFetch = () => {
      globalThis.fetch = previousFetch;
    };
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
    restoreFetch();
    await restoreDom();
  });

  async function mount(node: React.ReactElement) {
    root?.unmount();
    root = createRoot(host);
    await act(async () => {
      root!.render(node);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }

  function textarea(): HTMLTextAreaElement {
    const el = dom.document.querySelector('[aria-label="Message"]') as HTMLTextAreaElement | null;
    assert.ok(el, 'the composer textarea is mounted');
    return el!;
  }

  async function typeText(value: string) {
    const el = textarea();
    const setValue = Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, 'value')?.set;
    assert.equal(typeof setValue, 'function');
    await act(async () => {
      setValue!.call(el, value);
      el.dispatchEvent(new dom.Event('input', { bubbles: true }));
    });
  }

  /** Dispatch a keydown. Returns whether the browser default was left in place. */
  function press(init: KeyboardEventInit): boolean {
    const event = new dom.KeyboardEvent('keydown', { bubbles: true, cancelable: true, ...init });
    return textarea().dispatchEvent(event);
  }

  /** The chat menu opens on mousedown. linkedom's click() is a plain Event, which Base UI rejects. */
  async function pressPointer(el: HTMLElement) {
    await act(async () => {
      el.dispatchEvent(new dom.MouseEvent('mousedown', { bubbles: true, cancelable: true }));
      el.dispatchEvent(new dom.MouseEvent('mouseup', { bubbles: true, cancelable: true }));
      el.dispatchEvent(new dom.MouseEvent('click', { bubbles: true, cancelable: true }));
    });
  }

  /**
   * linkedom does not insert characters for a keydown. When the composer leaves the default
   * in place, apply the textarea's Enter default (a newline) and commit it through input.
   */
  async function insertNewlineIfAllowed(allowed: boolean) {
    if (!allowed) return;
    const el = textarea();
    const setValue = Object.getOwnPropertyDescriptor(dom.HTMLTextAreaElement.prototype, 'value')?.set;
    const value = el.value;
    const start = el.selectionStart ?? value.length;
    const end = el.selectionEnd ?? value.length;
    await act(async () => {
      setValue!.call(el, `${value.slice(0, start)}\n${value.slice(end)}`);
      el.dispatchEvent(new dom.Event('input', { bubbles: true }));
    });
  }

  it('Enter sends and clears the input', async () => {
    sendResult = { ok: true };
    sent.length = 0;
    await mount(React.createElement(AgentChat, { agentId: 'agent-1', agentKey: 'ada' }));
    await typeText('hello');
    await act(async () => {
      assert.equal(press({ key: 'Enter' }), false, 'Enter is swallowed so the textarea does not also break the line');
    });
    assert.deepEqual(sent, ['hello']);
    assert.equal(textarea().value, '');
  });

  it('Shift+Enter inserts a newline and does not send', async () => {
    sendResult = { ok: true };
    sent.length = 0;
    await mount(React.createElement(AgentChat, { agentId: 'agent-1', agentKey: 'ada' }));
    await typeText('hello');
    let allowed = false;
    await act(async () => {
      allowed = press({ key: 'Enter', shiftKey: true });
    });
    assert.equal(allowed, true, 'Shift+Enter is not swallowed');
    assert.deepEqual(sent, []);
    await insertNewlineIfAllowed(allowed);
    assert.equal(textarea().value, 'hello\n');
    assert.deepEqual(sent, []);
  });

  it('IME composition does not send', async () => {
    sendResult = { ok: true };
    sent.length = 0;
    await mount(React.createElement(AgentChat, { agentId: 'agent-1', agentKey: 'ada' }));
    await typeText('kon');
    await act(async () => {
      assert.equal(press({ key: 'Enter', isComposing: true }), true, 'a composition Enter is left to the IME');
    });
    assert.deepEqual(sent, []);
    assert.equal(textarea().value, 'kon');
  });

  it('a refused send restores the text and the context chip', async () => {
    sendResult = { ok: false, error: { kind: 'conflict', message: 'busy' } };
    sent.length = 0;
    await mount(React.createElement(AgentChat, { agentId: 'agent-1', agentKey: 'ada', initialContext: context }));
    assert.match(dom.document.body.innerHTML, /data-context-id="i-1"/);
    await typeText('hello');
    await act(async () => {
      press({ key: 'Enter' });
      await Promise.resolve();
    });
    assert.deepEqual(sent, ['hello']);
    assert.equal(textarea().value, 'hello', 'the refused text is back in the box');
    assert.match(dom.document.body.innerHTML, /data-context-id="i-1"/, 'the context chip is restored');
  });

  it('Clear chat empties the input', async () => {
    sendResult = { ok: true };
    await mount(React.createElement(AgentChat, { agentId: 'agent-1', agentKey: 'ada' }));
    await typeText('draft to clear');
    assert.equal(textarea().value, 'draft to clear');
    const menu = dom.document.querySelector('[aria-label="Chat options"]') as HTMLButtonElement | null;
    assert.ok(menu, 'the chat menu trigger is mounted');
    await pressPointer(menu!);
    const item = dom.document.querySelector('[data-chat-menu-item="clear"]') as HTMLElement | null;
    assert.ok(item, 'Clear chat is in the open menu');
    await pressPointer(item!);
    const confirm = [...dom.document.querySelectorAll('button')].find(
      (b) => b.textContent === 'Clear chat' && b.closest('[data-clear-chat-confirm]'),
    ) as HTMLButtonElement | undefined;
    assert.ok(confirm, 'the confirm dialog offers Clear chat');
    await pressPointer(confirm!);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.equal(textarea().value, '');
  });
});
