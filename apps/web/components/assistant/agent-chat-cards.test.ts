/**
 * WID-3: chat cards in the assistant chat view — a card the run waits on renders in place (no generic
 * Continue / Decline row), hands its answer / dismissal to the chat with the tool call id, and renders
 * locked once the tool result says it was answered or dismissed. While the run is parked on a card, a
 * notice names it and offers Dismiss card / Stop (or a link when the card is in another chat).
 */
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { initialAgentChatState, type AgentChatItem, type AgentChatState } from '../../lib/agui/client/chat-state';

type View = typeof import('./agent-chat');
let AgentChatView: View['AgentChatView'];
let widgetOutcome: View['widgetOutcome'];
let pendingCardDescription: View['pendingCardDescription'];
let WidgetToolCall: unknown;

const noop = () => {};
const CALL = 'card-1';
const ARGS = JSON.stringify({ question: 'Which plan?', options: [{ id: 'a', label: 'Plan A' }, { id: 'b', label: 'Plan B' }] });

function toolItem(extra: Partial<Extract<AgentChatItem, { kind: 'tool' }>> = {}): AgentChatItem {
  return { kind: 'tool', id: CALL, name: 'askChoice', argsText: ARGS, status: 'suspended', ...extra };
}

function props(state: Partial<AgentChatState>, extra: Record<string, unknown> = {}) {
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
    ...extra,
  };
}

const suspended = {
  items: [toolItem()],
  pendingTools: [{ toolCallId: CALL, toolName: 'askChoice', reason: 'tool_suspended' as const, args: null }],
};

const REACT_MEMO = Symbol.for('react.memo');

/** Plain function component, or the inner function of a React.memo wrapper (#373). */
function componentFunction(type: unknown): ((props: unknown) => React.ReactNode) | null {
  if (typeof type === 'function') return type as (props: unknown) => React.ReactNode;
  if (type && typeof type === 'object' && (type as { $$typeof?: symbol }).$$typeof === REACT_MEMO) {
    const inner = (type as { type?: unknown }).type;
    if (typeof inner === 'function') return inner as (props: unknown) => React.ReactNode;
  }
  return null;
}

/** The WidgetToolCall element in the view's tree (function components expanded). */
function widgetElement(node: React.ReactNode): Record<string, any> | undefined {
  if (node == null || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) {
    for (const n of node) {
      const found = widgetElement(n);
      if (found) return found;
    }
    return undefined;
  }
  if (!React.isValidElement(node)) return undefined;
  const p = node.props as Record<string, any>;
  if (node.type === WidgetToolCall) return p;
  const fn = componentFunction(node.type);
  const name = fn?.name ?? '';
  if (fn && /^[A-Z]/.test(name) && name !== 'Button') {
    try {
      return widgetElement(fn(p));
    } catch {
      return widgetElement(p.children);
    }
  }
  return widgetElement(p.children);
}

describe('WID-3 chat cards in the assistant chat view', () => {
  before(async () => {
    (globalThis as { React?: unknown }).React = React;
    ({ AgentChatView, widgetOutcome, pendingCardDescription } = await import('./agent-chat'));
    ({ WidgetToolCall } = await import('./widgets/widget-tool-call'));
  });

  it('a card the run waits on renders in place, without the generic Continue / Decline row', () => {
    const html = renderToStaticMarkup(React.createElement(AgentChatView, props(suspended, { onWidgetAnswer: noop })));
    assert.match(html, /data-card="choice"/);
    assert.match(html, /data-card-status="pending"/);
    assert.match(html, /Plan A/);
    assert.doesNotMatch(html, /data-pending-tool=/);
    assert.doesNotMatch(html, /data-widget="fallback"/);
  });

  it('other suspended tools still get the Continue row', () => {
    const html = renderToStaticMarkup(
      React.createElement(
        AgentChatView,
        props({
          items: [toolItem({ name: 'web_search', argsText: '{"q":"x"}' })],
          pendingTools: [{ toolCallId: CALL, toolName: 'web_search', reason: 'tool_suspended', args: null }],
        }),
      ),
    );
    assert.match(html, /data-pending-tool="card-1"/);
    // CHAT-2: a tool with no widget renders the tool state card (not the WID-1 fallback card).
    assert.match(html, /data-tool-card="true"[^>]*data-tool-state="waiting"/);
  });

  it('the card hands its answer and its dismissal to the chat with the tool call id', () => {
    const answers: unknown[][] = [];
    const dismissed: string[] = [];
    const view = AgentChatView(
      props(suspended, { onWidgetAnswer: (...a: unknown[]) => answers.push(a), onWidgetDismiss: (id: string) => dismissed.push(id) }),
    );
    const w = widgetElement(view)!;
    assert.equal(w.answerable, true);
    assert.equal(w.busy, false);
    w.onAnswer({ toolResult: '{}', record: { toolCallId: CALL, answer: { choice: 'b' } } });
    w.onDismiss();
    assert.deepEqual(answers, [[CALL, { choice: 'b' }]]);
    assert.deepEqual(dismissed, [CALL]);
  });

  it('read-only without handlers, and not answerable unless the run waits on it', () => {
    assert.equal(widgetElement(AgentChatView(props(suspended)))!.answerable, false);
    const running = props({ items: [toolItem({ status: 'running' })] }, { onWidgetAnswer: noop });
    assert.equal(widgetElement(AgentChatView(running))!.answerable, false);
  });

  it('while the answer is sending the card is busy; a refused send counts an attempt so it can be answered again', () => {
    const sending = props({ ...suspended, items: [toolItem({ widgetSend: { phase: 'sending', attempts: 0 } })] }, { onWidgetAnswer: noop });
    assert.equal(widgetElement(AgentChatView(sending))!.busy, true);
    assert.match(renderToStaticMarkup(React.createElement(AgentChatView, sending)), /Sending…/);
    const failed = props({ ...suspended, items: [toolItem({ widgetSend: { phase: 'failed', attempts: 2 } })] }, { onWidgetAnswer: noop });
    const w = widgetElement(AgentChatView(failed))!;
    assert.equal(w.busy, false);
    assert.equal(w.attempt, 2);
  });

  it('answered and dismissed cards render locked from the tool result', () => {
    const answered = toolItem({ status: 'done', result: JSON.stringify({ widget: 'askChoice', version: 1, answer: { choice: 'b' } }) });
    assert.deepEqual(widgetOutcome(answered as never), { answer: { choice: 'b' }, dismissed: false });
    const html = renderToStaticMarkup(React.createElement(AgentChatView, props({ items: [answered] }, { onWidgetAnswer: noop })));
    assert.match(html, /data-card-status="answered"/);
    assert.match(html, /Chosen: Plan B/);
    assert.doesNotMatch(html, />Choose</);

    const dismissedItem = toolItem({ status: 'done', result: JSON.stringify({ widget: 'askChoice', version: 1, dismissed: true }) });
    assert.deepEqual(widgetOutcome(dismissedItem as never), { dismissed: true });
    const d = renderToStaticMarkup(React.createElement(AgentChatView, props({ items: [dismissedItem] })));
    assert.match(d, /data-card-status="dismissed"/);
    assert.match(d, /Dismissed without an answer\./);

    // A result for another widget name, or an error result, is not taken as this card's outcome.
    assert.deepEqual(widgetOutcome(toolItem({ status: 'done', result: JSON.stringify({ widget: 'askForm', version: 1, dismissed: true }) }) as never), { dismissed: false });
    assert.deepEqual(widgetOutcome(toolItem({ status: 'error', result: 'boom' }) as never), { dismissed: false });
  });

  it('multiSelect (WID-MS): one card renders one checkbox group, and a choices[] result replays with every chosen label', () => {
    const multiArgs = JSON.stringify({
      question: 'Which extras?',
      options: [{ id: 'a', label: 'Plan A' }, { id: 'b', label: 'Plan B' }],
      multiSelect: true,
      maxSelected: 1,
    });
    const multiSuspended = {
      items: [toolItem({ argsText: multiArgs })],
      pendingTools: [{ toolCallId: CALL, toolName: 'askChoice', reason: 'tool_suspended' as const, args: null }],
    };
    const pending = renderToStaticMarkup(React.createElement(AgentChatView, props(multiSuspended, { onWidgetAnswer: noop })));
    assert.match(pending, /data-card="choice"/);
    assert.equal(pending.match(/type="checkbox"/g)?.length, 2); // one card of checkboxes, not one toggle per item
    assert.match(pending, /0 of 1 selected/);

    const answered = toolItem({ argsText: multiArgs, status: 'done', result: JSON.stringify({ widget: 'askChoice', version: 2, answer: { choices: ['a', 'b'] } }) });
    assert.deepEqual(widgetOutcome(answered as never), { answer: { choices: ['a', 'b'] }, dismissed: false });
    const html = renderToStaticMarkup(React.createElement(AgentChatView, props({ items: [answered] }, { onWidgetAnswer: noop })));
    assert.match(html, /Chosen: Plan A, Plan B/);
    assert.doesNotMatch(html, />Choose</);
  });

  it('a parked card is named in a notice with Dismiss card and Stop, and the status says it waits for an answer', () => {
    const stops: number[] = [];
    const dismissed: string[] = [];
    const p = props(suspended, { onWidgetAnswer: noop, onWidgetDismiss: (id: string) => dismissed.push(id), onStop: () => stops.push(1) });
    const html = renderToStaticMarkup(React.createElement(AgentChatView, p));
    assert.match(html, /data-parked-widget="card-1"/);
    assert.match(html, /The choice card \(“Which plan\?”\) is waiting for your answer/);
    assert.match(html, />Dismiss card</);
    assert.match(html, />Stop</);
    assert.match(html, /data-parked="true"[^>]*>Waiting for your answer</);
    assert.match(html, /data-status="idle"/);

    // The notice's buttons call dismiss (with the call id) and stop.
    const notice = findByProp(AgentChatView(p), 'data-parked-widget')!;
    const buttons = collect(notice, (n) => typeof n.props.onClick === 'function');
    buttons.forEach((b) => b.props.onClick());
    assert.deepEqual(dismissed, [CALL]);
    assert.equal(stops.length, 1);
  });

  it('no notice when nothing is parked, or while a run is open', () => {
    const idle = renderToStaticMarkup(React.createElement(AgentChatView, props({})));
    assert.doesNotMatch(idle, /data-parked-widget/);
    assert.match(idle, />Idle</);
    const running = renderToStaticMarkup(React.createElement(AgentChatView, props({ ...suspended, status: 'running' })));
    assert.doesNotMatch(running, /data-parked-widget/);
  });

  it('a card parked in another chat (e.g. before Clear chat) is named, has no Dismiss here, and offers Stop to continue', () => {
    const parked = { threadId: 'thread-0', toolCallId: 'card-0', toolName: 'askForm', label: 'Setup', elsewhere: true };
    const html = renderToStaticMarkup(
      React.createElement(AgentChatView, props({ parked }, { onWidgetDismiss: noop, chatHref: (t: string) => `/assistant/alice/${t}` })),
    );
    assert.match(html, /data-parked-elsewhere="true"/);
    // ASYNC-0 Slice B: not a silent strand; it says where the card is and how to continue here.
    assert.match(html, /A form card from an earlier conversation \(“Setup”\) is still waiting for an answer\. Stop it to continue here\./);
    assert.match(html, /href="\/assistant\/alice\/thread-0"/);
    assert.doesNotMatch(html, />Dismiss card</);
    assert.match(html, />Stop it and continue here</);
    // Without a link (the assistant view has none for earlier threads), Stop is still offered.
    const noLink = renderToStaticMarkup(React.createElement(AgentChatView, props({ parked }, { onWidgetDismiss: noop })));
    assert.doesNotMatch(noLink, /Open that chat/);
    assert.match(noLink, /data-parked-stop[^>]*>Stop it and continue here</);
  });

  it('pendingCardDescription names the waiting card for the Clear chat confirm', () => {
    assert.equal(pendingCardDescription(null), null);
    assert.equal(
      pendingCardDescription({ threadId: 't', toolCallId: 'c', toolName: 'askForm', label: 'Setup', elsewhere: false }),
      'form card (“Setup”)',
    );
    assert.equal(pendingCardDescription({ threadId: 't', toolCallId: 'c', toolName: 'unknownTool', elsewhere: false }), 'widget card');
    // S8 (#193): the client label for the task list card, through the shared CARD_KIND
    // (lib/assistant/card-kind.ts, #201 soft S3) — kept in step with lib/agui/parked-widgets.ts.
    assert.equal(
      pendingCardDescription({ threadId: 't', toolCallId: 'c', toolName: 'showTaskList', label: 'What I am working on', elsewhere: false }),
      'task list card (“What I am working on”)',
    );
  });

  // #201 soft S3 (M17 drift class): the client names cards through the shared map, not a hand copy.
  it('parkedCardKind names cards through the shared CARD_KIND module (S3)', async () => {
    const src = readFileSync(join(__dirname, 'agent-chat.tsx'), 'utf8');
    assert.match(src, /import \{ cardKindName \} from '@\/lib\/assistant\/card-kind'/);
    assert.doesNotMatch(src, /const CARD_KIND/);
    const { parkedCardKind } = await import('./agent-chat');
    assert.equal(parkedCardKind({ toolName: 'showTaskList' }), 'task list card');
    assert.equal(parkedCardKind({ toolName: 'askChoice' }), 'choice card');
    assert.equal(parkedCardKind({ toolName: 'someUnknownTool' }), 'widget card');
  });

  // #215 soft S21a: behavioural parity, not literal pins. A renamed hand-copy (mutant M8:
  // `const CLIENT_CARD_KIND` — the S3 source scan only bans the literal `const CARD_KIND`, and
  // the import line is left in place) with one drifted key passes every literal pin on each
  // side; comparing the two helpers per CARD_KIND key catches the drift whatever the map is
  // called on either side.
  it('widgetCardKind (server) and parkedCardKind (client) name every CARD_KIND key identically (S21a)', async () => {
    const { CARD_KIND } = await import('../../lib/assistant/card-kind');
    const { parkedCardKind } = await import('./agent-chat');
    const { widgetCardKind } = await import('../../lib/agui/parked-widgets');
    const keys = Object.keys(CARD_KIND);
    assert.ok(keys.length >= 5, 'CARD_KIND registers the five card tools — the parity loop must not be vacuous');
    for (const k of keys) {
      assert.equal(widgetCardKind(k), parkedCardKind({ toolName: k }), `server/client naming drift on ${k}`);
    }
  });

  // #215 soft S21b (client side): parkedCardKind goes through the same Object.hasOwn lookup, so
  // an inherited name like `toString` falls back instead of stringifying Object.prototype.
  it('parkedCardKind falls back to "widget card" for prototype keys (S21b)', async () => {
    const { parkedCardKind } = await import('./agent-chat');
    assert.equal(parkedCardKind({ toolName: 'toString' }), 'widget card');
    assert.equal(parkedCardKind({ toolName: 'constructor' }), 'widget card');
  });

  it('a card whose parked run was stopped renders locked with a note', () => {
    const html = renderToStaticMarkup(React.createElement(AgentChatView, props({ items: [toolItem({ status: 'stopped' })] }, { onWidgetAnswer: noop })));
    assert.match(html, /Run stopped — this card no longer takes an answer\./);
    assert.equal(widgetElement(AgentChatView(props({ items: [toolItem({ status: 'stopped' })] }, { onWidgetAnswer: noop })))!.answerable, false);
    assert.doesNotMatch(html, /data-parked-widget/);
  });
});

/** Expands function components (not Button) and returns matching elements. */
function collect(node: React.ReactNode, match: (n: React.ReactElement<any>) => boolean, out: React.ReactElement<any>[] = []) {
  if (node == null || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    node.forEach((n) => collect(n, match, out));
    return out;
  }
  if (!React.isValidElement(node)) return out;
  const el = node as React.ReactElement<any>;
  if (match(el)) out.push(el);
  const fn = componentFunction(el.type);
  const name = fn?.name ?? '';
  if (fn && /^[A-Z]/.test(name) && name !== 'Button') {
    try {
      collect(fn(el.props), match, out);
      return out;
    } catch {
      /* hooks: fall through to children */
    }
  }
  if (match(el) && el.type !== 'div') return out;
  collect(el.props?.children, match, out);
  return out;
}

const findByProp = (node: React.ReactNode, prop: string) => collect(node, (n) => typeof n.type === 'string' && n.props?.[prop] !== undefined)[0];
