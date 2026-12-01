/**
 * #373: a notice poll that parses the same page must keep the state and row objects already shown.
 * mergeHistory used to allocate a new items array on every non-empty page, so the 4s idle poll
 * re-rendered the transcript even when nothing had changed.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { act } from 'react';
import { parseHTML } from 'linkedom';
import {
  appendTaskResultWake,
  initialAgentChatState,
  mergeHistory,
  mergeHistoryPage,
  setNoticeResultExpansion,
  type AgentChatItem,
  type AgentChatState,
} from './chat-state';

const user = (id: string, text: string, delivery: 'delivered' | 'queued' | 'failed' = 'delivered'): AgentChatItem => ({
  kind: 'user',
  id,
  text,
  mode: 'run',
  delivery,
});
const assistant = (id: string, text: string): AgentChatItem => ({ kind: 'assistant', id, text, streaming: false });
const notice = (id: string, text: string, extra: Partial<Extract<AgentChatItem, { kind: 'notice' }>> = {}): Extract<AgentChatItem, { kind: 'notice' }> => ({
  kind: 'notice',
  id,
  noticeKind: 'task-progress',
  stage: 'done',
  text,
  ...extra,
});

function state(items: AgentChatItem[], extra: Partial<AgentChatState> = {}): AgentChatState {
  return { ...initialAgentChatState, items, ...extra };
}

/** A fresh parse of the same rows (new objects, same contents), as chatItemsFromStoredMessages does. */
function reparsed(items: readonly AgentChatItem[]): AgentChatItem[] {
  return items.map((it) => ({ ...it }));
}

describe('#373 mergeHistory / mergeHistoryPage referential identity', () => {
  it('a no-op mergeHistory returns the same state and the same row objects', () => {
    const shown = [user('u1', 'Hi'), assistant('a1', 'Hello **there**'), notice('n1', 'Background task done: "Ship".')];
    const local = state(shown, { storedUserIds: new Set(['u1']) });
    const merged = mergeHistory(local, reparsed(shown));
    assert.equal(merged, local, 'unchanged page keeps the state reference (subscribers are not notified)');
    assert.equal(merged.items, local.items);
    assert.equal(merged.items[0], shown[0]);
    assert.equal(merged.items[1], shown[1]);
    assert.equal(merged.items[2], shown[2]);
  });

  it('a changed row replaces only that object; siblings keep their identity', () => {
    const shown = [user('u1', 'Hi'), assistant('a1', 'Hello'), notice('n1', 'started')];
    const local = state(shown);
    const page = reparsed(shown);
    (page[1] as { text: string }).text = 'Hello, updated';
    const merged = mergeHistory(local, page);
    assert.notEqual(merged, local);
    assert.equal(merged.items[0], shown[0], 'the unchanged user row is the same object');
    assert.notEqual(merged.items[1], shown[1]);
    assert.equal((merged.items[1] as { text: string }).text, 'Hello, updated');
    assert.equal(merged.items[2], shown[2], 'the unchanged notice is the same object');
  });

  it('a new notice is merged once and a second identical poll is a no-op', () => {
    const shown = [user('u1', 'Hi'), assistant('a1', 'On it')];
    const local = state(shown, { storedUserIds: new Set(['u1']) });
    const arrived = notice('n1', 'Background task done: "Vendor".', { stage: 'done', taskId: 't1' });
    const once = mergeHistory(local, [...reparsed(shown), arrived]);
    assert.notEqual(once, local);
    assert.equal(once.items[0], shown[0]);
    assert.equal(once.items[1], shown[1]);
    assert.equal(once.items[2], arrived);
    const again = mergeHistory(once, [...reparsed(shown), { ...arrived }]);
    assert.equal(again, once, 'the poll after the notice landed does not allocate');
    assert.equal(again.items.length, 3);
  });

  it('a technical-text change on a failed notice still replaces that row (#371)', () => {
    const shown = notice('n1', 'Background task FAILED: worker died.', {
      stage: 'failed',
      technical: 'exit 137',
      detailsOpen: true,
    });
    const local = state([shown]);
    const parsed = notice('n1', 'Background task FAILED: worker died.', { stage: 'failed', technical: 'exit 137 — oom' });
    const merged = mergeHistory(local, [parsed]);
    assert.notEqual(merged, local);
    assert.equal((merged.items[0] as { technical?: string }).technical, 'exit 137 — oom');
    // The stored copy wins, including dropping a client-only detailsOpen the store does not have.
    assert.equal((merged.items[0] as { detailsOpen?: boolean }).detailsOpen, undefined);
  });

  it('a notice that differs only in technical replaces that row; the sibling keeps its identity (M10)', () => {
    // Every other field matches, including detailsOpen. The older cell also drops detailsOpen,
    // so a chatItemEqual that ignores `technical` still sees a change there.
    const sibling = assistant('a1', 'stay');
    const shown = notice('n1', 'Background task FAILED: worker died.', {
      stage: 'failed',
      technical: 'exit 137',
      detailsOpen: true,
    });
    const parsed = notice('n1', 'Background task FAILED: worker died.', {
      stage: 'failed',
      technical: 'exit 137 — oom',
      detailsOpen: true,
    });
    const merged = mergeHistory(state([sibling, shown]), [{ ...sibling }, parsed]);
    assert.equal(merged.items[0], sibling, 'the unchanged sibling keeps its identity');
    assert.notEqual(merged.items[1], shown, 'a technical-only change is a new row');
    assert.equal((merged.items[1] as { technical?: string }).technical, 'exit 137 — oom');
    assert.equal((merged.items[1] as { detailsOpen?: boolean }).detailsOpen, true);
  });

  it('a notice that differs only in resultWake/ephemeral replaces that row; the sibling keeps its identity (N18)', () => {
    // Gate N18 (chat-state.ts chatItemEqual notice arm): dropping the resultWake or the
    // ephemeral comparison makes the 4s poll silently KEEP the stale row object.
    const sibling = assistant('a1', 'steady sibling');
    const shown = notice('n1', 'Background task done.', {
      taskId: 't1',
      runId: 'r1',
      resultWake: false,
      ephemeral: false,
    });
    const merged = mergeHistory(state([sibling, shown]), [{ ...sibling }, { ...shown, resultWake: true }]);
    assert.notEqual(merged.items[1], shown, 'resultWake-only change must replace the row object');
    assert.equal((merged.items[1] as Extract<AgentChatItem, { kind: 'notice' }>).resultWake, true);
    assert.equal(merged.items[0], sibling, 'sibling keeps its identity');

    const eph = notice('n2', 'Result is on the way…', { taskId: 't2', ephemeral: false });
    const m2 = mergeHistory(state([sibling, eph]), [{ ...sibling }, { ...eph, ephemeral: true }]);
    assert.notEqual(m2.items[1], eph, 'ephemeral-only change must replace the row object');
    assert.equal(m2.items[0], sibling);
  });

  it('mergeHistoryPage: the second identical newest page keeps the state reference', () => {
    const older = user('o1', 'earlier');
    const page = [user('u1', 'Hi'), assistant('a1', 'Yo')];
    const local = state([older, ...page], { history: { hasMore: true, cursor: 'o1', loading: false }, storedUserIds: new Set(['o1', 'u1']) });
    const first = mergeHistoryPage(local, reparsed(page), { hasMore: true, cursor: 'u1' });
    assert.equal(first, local, 'page already shown, same contents');
    assert.equal(first.items[0], older);
    assert.equal(first.items[1], page[0]);
    const second = mergeHistoryPage(first, reparsed(page), { hasMore: true, cursor: 'u1' });
    assert.equal(second, first);
    assert.equal(second.items, first.items);

    const edited = reparsed(page);
    (edited[1] as { text: string }).text = 'Yo!';
    const changed = mergeHistoryPage(first, edited, { hasMore: true, cursor: 'u1' });
    assert.notEqual(changed, first);
    assert.equal(changed.items[0], older, 'the older page stays the same object');
    assert.equal(changed.items[1], page[0]);
    assert.equal((changed.items[2] as { text: string }).text, 'Yo!');
    assert.equal(changed.history, first.history, 'an unchanged cursor is the same pager object');
  });

  it('mergeHistoryPage still applies a new cursor, then a repeat poll is a no-op', () => {
    const page = [user('u1', 'Hi'), assistant('a1', 'Yo')];
    const local = state(page);
    const opened = mergeHistoryPage(local, reparsed(page), { hasMore: true, cursor: 'u1' });
    assert.notEqual(opened, local);
    assert.deepEqual(opened.history, { hasMore: true, cursor: 'u1', loading: false });
    assert.equal(opened.items[0], page[0], 'the shown user row is reused');
    assert.equal(opened.items[1], page[1]);
    const polled = mergeHistoryPage(opened, reparsed(page), { hasMore: true, cursor: 'u1' });
    assert.equal(polled, opened);
  });

  it('a field change replaces that row; unchanged rows keep their reference', () => {
    const sibling = assistant('a1', 'stay');
    const shown = notice('n1', 'Started "Ship".', { stage: 'started', taskId: 't1', runId: 'r1' });
    const swap = (next: AgentChatItem) => {
      const local = state([sibling, shown]);
      const merged = mergeHistory(local, [{ ...sibling }, next]);
      assert.notEqual(merged, local);
      assert.equal(merged.items[0], sibling, 'the unchanged assistant row is the same object');
      assert.notEqual(merged.items[1], shown, 'the edited notice is a new object');
      return merged.items[1]!;
    };
    assert.equal((swap({ ...shown, text: 'Done "Ship".' } as AgentChatItem) as { text: string }).text, 'Done "Ship".');
    assert.equal((swap({ ...shown, stage: 'done' } as AgentChatItem) as { stage: string }).stage, 'done');
    assert.equal((swap({ ...shown, taskId: 't2' } as AgentChatItem) as { taskId?: string }).taskId, 't2');
    assert.equal((swap({ ...shown, runId: 'r2' } as AgentChatItem) as { runId?: string }).runId, 'r2');

    const sent = user('u1', 'Hi');
    const delivery = mergeHistory(state([sibling, sent]), [{ ...sibling }, { ...sent, delivery: 'failed' } as AgentChatItem]);
    assert.equal(delivery.items[0], sibling);
    assert.notEqual(delivery.items[1], sent);
    assert.equal((delivery.items[1] as { delivery: string }).delivery, 'failed');

    const tool: AgentChatItem = { kind: 'tool', id: 'c1', name: 'ask', argsText: '{}', status: 'done', result: 'ok' };
    const status = mergeHistory(state([sibling, tool]), [{ ...sibling }, { ...tool, status: 'error' }]);
    assert.equal(status.items[0], sibling);
    assert.notEqual(status.items[1], tool);
    assert.equal((status.items[1] as { status: string }).status, 'error');

    const result = mergeHistory(state([sibling, tool]), [{ ...sibling }, { ...tool, result: 'nope' }]);
    assert.equal(result.items[0], sibling);
    assert.notEqual(result.items[1], tool);
    assert.equal((result.items[1] as { result?: string }).result, 'nope');
  });

  it('a waiting tool keeps its local object, and an identical poll does not allocate', () => {
    const tool: AgentChatItem = { kind: 'tool', id: 'c1', name: 'ask', argsText: '{}', status: 'awaiting_approval' };
    const local = state([tool]);
    const parsed: AgentChatItem = { kind: 'tool', id: 'c1', name: 'ask', argsText: '{}', status: 'running' };
    const merged = mergeHistory(local, [parsed]);
    assert.equal(merged, local);
    assert.equal(merged.items[0], tool);
    assert.equal((merged.items[0] as { status: string }).status, 'awaiting_approval');
  });

  // TB-370-FIX4b (#370 x #373 overlap, gate 28c6525 §6): every field chatItemEqual gained for
  // the retry queue is one cell here — a change in ONLY that field must allocate a new row and
  // must leave the untouched sibling alone. Each cell is the designated killer of the
  // drop-the-field mutant for that comparator field (see ~/tb-370-fix4b-out/MUTANTS.json).
  const failureFixture = (technical: string) => ({
    category: 'provider_unavailable',
    retryable: true,
    friendly: { title: 'Couldn’t send', hint: 'Retry when ready.' },
    technical,
  });

  /** One row changed by exactly one field; the sibling is reparsed as a fresh equal object. */
  function swapOne(shown: AgentChatItem, next: AgentChatItem): AgentChatItem {
    const sibling = assistant('a-sib', 'stay');
    const local = state([sibling, shown]);
    const merged = mergeHistory(local, [{ ...sibling }, { ...next }]);
    assert.notEqual(merged, local, 'a field-only change allocates a new state');
    assert.equal(merged.items[0], sibling, 'the untouched sibling keeps its identity');
    assert.notEqual(merged.items[1], shown, 'the field-only change is a new row object');
    return merged.items[1]!;
  }

  it('a user row that differs only in attempts replaces that row (FIX4b chatItemEqual.attempts)', () => {
    const shown = { ...user('u1', 'deploy it', 'failed'), attempts: 1 } as AgentChatItem;
    const next = { ...user('u1', 'deploy it', 'failed'), attempts: 2 } as AgentChatItem;
    assert.equal((swapOne(shown, next) as { attempts?: number }).attempts, 2);
  });

  it('a user row that differs only in nextRetryAt replaces that row (FIX4b chatItemEqual.nextRetryAt)', () => {
    const shown = { ...user('u1', 'deploy it', 'failed'), nextRetryAt: undefined } as AgentChatItem;
    const next = { ...user('u1', 'deploy it', 'failed'), nextRetryAt: 1_732_000_000_000 } as AgentChatItem;
    assert.equal((swapOne(shown, next) as { nextRetryAt?: number }).nextRetryAt, 1_732_000_000_000);
  });

  it('a user row that differs only inside failure replaces that row (FIX4b chatItemEqual.failure)', () => {
    const shown = {
      ...user('u1', 'deploy it', 'failed'),
      failure: failureFixture('exit 137'),
    } as AgentChatItem;
    const next = {
      ...user('u1', 'deploy it', 'failed'),
      failure: failureFixture('exit 137 — oom'),
    } as AgentChatItem;
    assert.equal(
      ((swapOne(shown, next) as { failure?: { technical?: string } }).failure ?? {}).technical,
      'exit 137 — oom',
    );
  });

  it('a user row that differs only in clientMessageId replaces that row (FIX4b chatItemEqual.clientMessageId)', () => {
    const shown = { ...user('u1', 'deploy it'), clientMessageId: undefined } as AgentChatItem;
    const next = { ...user('u1', 'deploy it'), clientMessageId: 'key-fix4b-1' } as AgentChatItem;
    assert.equal((swapOne(shown, next) as { clientMessageId?: string }).clientMessageId, 'key-fix4b-1');
  });

  it('an assistant row that differs only in partial replaces that row (FIX4b chatItemEqual.partial)', () => {
    const shown = assistant('a1', 'partial answer');
    const next: AgentChatItem = { ...(assistant('a1', 'partial answer') as object), partial: true } as AgentChatItem;
    assert.equal((swapOne(shown, next) as { partial?: boolean }).partial, true);
  });
});

// TB-370-FIX4b (#370 x #373 overlap, gate 28c6525 §6): the userActions object threaded from
// AgentChat -> AgentChatView -> ChatTranscript -> ItemView participates in BOTH memo
// comparators (itemViewPropsEqual / transcriptPropsEqual), and the container memoises it
// (chatRef + React.useMemo). One cell per comparator + one for the container memo. Render
// counts come from the #373 probe; scaffold mirrors agent-chat-typing-render.test.ts.
type Counts = { agent: number; transcript: number; item: number; markdown: number };
const counts = (): Counts => ({ agent: 0, transcript: 0, item: 0, markdown: 0 });
const probeFor = (c: Counts) => ({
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
});

const noop = () => {};
const domUser: AgentChatItem = { kind: 'user', id: 'u1', text: 'deploy it', mode: 'run', delivery: 'delivered' };
const domReply: AgentChatItem = { kind: 'assistant', id: 'a1', text: 'On it', streaming: false };
const domState: AgentChatState = { ...initialAgentChatState, items: [domUser, domReply] };
const actionsA = { onRetry: () => {}, modelChoices: [] as { providerId: string; modelId: string; label?: string }[] };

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

describe('TB-370-FIX4b userActions identity through ItemView / ChatTranscript / AgentChat', () => {
  const previous: Record<string, unknown> = {};
  let dom: LinkedomWindow;
  let createRoot: typeof import('react-dom/client').createRoot;
  let root: ReturnType<typeof import('react-dom/client').createRoot> | null = null;
  let host: HTMLElement;
  let AgentChatView: typeof import('../../../components/assistant/agent-chat').AgentChatView;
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
    ({ createRoot } = await import('react-dom/client'));
    ({ AgentChatView } = await import('../../../components/assistant/agent-chat'));
    const mod = await import('../../../components/assistant/agent-chat');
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

  /** Harness around the view: `bump` re-renders the parent with everything referentially
   *  identical; `swap-actions` re-renders it with a NEW userActions object and nothing else. */
  function viewHarness(probe: ReturnType<typeof probeFor>) {
    return function Harness() {
      const [tick, setTick] = React.useState(0);
      const [actions, setActions] = React.useState(actionsA);
      return React.createElement(
        React.Fragment,
        null,
        React.createElement('button', { type: 'button', 'aria-label': 'bump', onClick: () => setTick((n) => n + 1) }),
        React.createElement('button', { type: 'button', 'aria-label': 'swap-actions', onClick: () => setActions((a) => ({ ...a })) }),
        React.createElement(AgentChatView, {
          phase: 'ready',
          setupError: null,
          state: domState,
          draft: '',
          onDraftChange: noop,
          onSend: noop,
          onSteer: noop,
          onStop: noop,
          onToolDecision: noop,
          onDismissError: noop,
          userActions: actions,
          renderProbe: probe,
        }),
        React.createElement('span', { 'aria-hidden': true }, String(tick)),
      );
    };
  }

  it('ItemView re-renders when only the userActions prop changes and stays put when nothing changes (FIX4b itemViewPropsEqual.userActions)', async () => {
    const seen = counts();
    await mount(React.createElement(viewHarness(probeFor(seen))));
    assert.equal(seen.transcript, 1);
    assert.equal(seen.item, 2, 'both rows render on mount');
    const mounted = { ...seen };

    await act(async () => {
      (dom.document.querySelector('[aria-label="bump"]') as HTMLButtonElement).click();
    });
    assert.deepEqual(seen, mounted, 'a parent re-render with identical props does not re-render any row');

    await act(async () => {
      (dom.document.querySelector('[aria-label="swap-actions"]') as HTMLButtonElement).click();
    });
    assert.equal(seen.item, mounted.item + 2, 'a new userActions object re-renders every row (itemViewPropsEqual)');
  });

  it('ChatTranscript re-renders when only the userActions prop changes and stays put when nothing changes (FIX4b transcriptPropsEqual.userActions)', async () => {
    const seen = counts();
    await mount(React.createElement(viewHarness(probeFor(seen))));
    assert.equal(seen.transcript, 1);
    const mounted = { ...seen };

    await act(async () => {
      (dom.document.querySelector('[aria-label="bump"]') as HTMLButtonElement).click();
    });
    assert.deepEqual(seen, mounted, 'identical props keep the memoised transcript frozen');

    await act(async () => {
      (dom.document.querySelector('[aria-label="swap-actions"]') as HTMLButtonElement).click();
    });
    assert.equal(seen.transcript, mounted.transcript + 1, 'a new userActions object re-renders the list (transcriptPropsEqual)');
  });

  it('AgentChat memoises userActions: a container re-render with a fresh chat object does not churn rows (FIX4b container memo)', async () => {
    const seen = counts();
    const probe = probeFor(seen);
    const mod = await import('../../../components/assistant/agent-chat');
    // Fresh chat OBJECT every call (the churn chatRef exists for); stable member identities,
    // so no other container useCallback churns — the only thing that can re-render the
    // transcript here is the userActions object losing its memo.
    const chatFns = {
      retry: () => undefined,
      discard: () => undefined,
      send: () => undefined,
      steer: () => undefined,
      abort: () => undefined,
      respondToTool: () => undefined,
      answerWidget: () => undefined,
      dismissWidget: () => undefined,
      clearError: () => undefined,
      loadPrevious: () => undefined,
      expandTaskResult: () => undefined,
    };
    mod.__test__.useAgentChat = () => ({
      phase: 'ready' as const,
      setupError: null,
      thread: null,
      state: domState,
      ...chatFns,
    });
    mod.__test__.useChatSendKeyMode = () => ['enter_sends', () => {}];

    function Harness() {
      const [tick, setTick] = React.useState(0);
      return React.createElement(
        React.Fragment,
        null,
        React.createElement('button', {
          type: 'button',
          'aria-label': 'bump-container',
          onClick: () => setTick((n) => n + 1),
        }),
        React.createElement(mod.AgentChat, { agentId: 'agent-1', agentKey: 'ada', renderProbe: probe }),
        React.createElement('span', { 'aria-hidden': true }, String(tick)),
      );
    }
    await mount(React.createElement(Harness));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    assert.ok(seen.agent >= 1 && seen.transcript >= 1 && seen.item >= 2, 'container, transcript and rows mounted');
    const settled = { ...seen };

    await act(async () => {
      (dom.document.querySelector('[aria-label="bump-container"]') as HTMLButtonElement).click();
    });
    await act(async () => {
      (dom.document.querySelector('[aria-label="bump-container"]') as HTMLButtonElement).click();
    });
    assert.ok(seen.agent >= settled.agent + 1, 'the container itself did re-render (fresh chat objects)');
    assert.equal(seen.transcript, settled.transcript, 'userActions memo held: the transcript did not re-render');
    assert.equal(seen.item, settled.item, 'no row re-rendered while chat state was unchanged');
  });
});

describe('MUST-L (#370 overlap): retry-queue user fields coexist with result-wake notice fields', () => {
  it('#L1: a retry-queued user item survives appendTaskResultWake + setNoticeResultExpansion untouched', () => {
    const failure = {
      category: 'network',
      retryable: true,
      retryAfterMs: 4000,
      friendly: { title: 'Connection dropped', hint: 'Retrying shortly.' },
      technical: 'stream reset',
      partial: true,
    };
    const retryUser: AgentChatItem = {
      ...user('u1', 'deploy it', 'queued'),
      clientMessageId: 'cm-1',
      attempts: 2,
      nextRetryAt: 123456,
      failure,
    } as AgentChatItem;
    const doneNotice = notice('n1', 'Background task done.', { taskId: 't1', runId: 'r1', resultWake: false });
    const s0 = state([retryUser, doneNotice]);

    const s1 = appendTaskResultWake(s0, { taskId: 't1', runId: 'r1' });
    assert.notEqual(s1, s0, 'the result-wake marker appends');
    assert.equal(s1.items[0], retryUser, '#370 retry item keeps its identity through the wake append');

    const s2 = setNoticeResultExpansion(s1, 't1', { loading: false, text: 'FULL [redacted] result' });
    assert.equal(s2.items[0], retryUser, '#370 retry item untouched by the expansion reducer');
    const expanded = s2.items.find((i) => i.kind === 'notice' && i.id === 'n1') as Extract<AgentChatItem, { kind: 'notice' }>;
    assert.equal(expanded.resultExpansion?.text, 'FULL [redacted] result');
    assert.equal(expanded.resultWake, false, 'the expansion never flips the wake flag');
    const transient = s2.items.find((i) => i.kind === 'notice' && (i as { id: string }).id.startsWith('transient-result:')) as
      Extract<AgentChatItem, { kind: 'notice' }>;
    assert.equal(transient.resultWake, true, 'the wake marker keeps its flag');
    const u2 = s2.items[0] as Extract<AgentChatItem, { kind: 'user' }>;
    assert.equal(u2.attempts, 2);
    assert.equal(u2.clientMessageId, 'cm-1');
    assert.equal((u2 as { failure?: unknown }).failure, failure, '#370 failure object survives by identity');

    // A poll reparsing the same rows must preserve BOTH field families by identity.
    const merged = mergeHistory(s2, reparsed(s2.items));
    assert.equal(merged.items[0], retryUser, 'retry fields survive the poll reparse');
    const mergedNotice = merged.items.find((i) => i.kind === 'notice' && i.id === 'n1') as Extract<AgentChatItem, { kind: 'notice' }>;
    assert.equal(mergedNotice.resultExpansion?.text, 'FULL [redacted] result', 'expansion survives the poll reparse');
    // Only the wake flag changes -> exactly that row is replaced (my arm), sibling identity holds.
    const beforeFlip = s2.items.find((i) => i.kind === 'notice' && (i as { id: string }).id === 'n1');
    const flipped = mergeHistory(s2, reparsed(s2.items.map((i) => (i.kind === 'notice' && (i as { id: string }).id === 'n1' ? { ...i, resultWake: true } : i))));
    assert.notEqual(flipped.items.find((i) => i.kind === 'notice' && (i as { id: string }).id === 'n1'), beforeFlip,
      'resultWake-only change replaces the row');
    assert.equal(flipped.items[0], retryUser, 'the notice flip never churns the retry item');
  });
});
