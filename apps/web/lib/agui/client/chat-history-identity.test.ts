/**
 * #373: a notice poll that parses the same page must keep the state and row objects already shown.
 * mergeHistory used to allocate a new items array on every non-empty page, so the 4s idle poll
 * re-rendered the transcript even when nothing had changed.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  initialAgentChatState,
  mergeHistory,
  mergeHistoryPage,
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
});
