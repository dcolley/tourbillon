/**
 * #165: sidebar thread list paging. Newest first, pinned ahead of unpinned, stable cursors,
 * no duplicate rows when a page overlaps or a thread is created, and the open thread stays put.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AssistantThread } from '../sidebar';
import {
  AssistantThreadListModel,
  compareThreadListRank,
  decodeThreadListCursor,
  encodeThreadListCursor,
  mergeSidebarThreadList,
  parseThreadListCursorParam,
  sliceThreadListPage,
  threadListRankFromThread,
  type AssistantThreadListClient,
  type ThreadListRank,
} from './list';

const at = (ms: number) => new Date(ms).toISOString();

function row(id: string, ms: number, extra: Partial<AssistantThread> = {}): AssistantThread {
  return {
    id,
    agentId: 'agent-a',
    title: extra.title ?? id,
    pinned: extra.pinned ?? false,
    unread: false,
    lastActivityAt: at(ms),
    createdAt: at(ms),
    updatedAt: at(ms),
    ...extra,
  };
}

function rank(id: string, activityMs: number, pinned = false): ThreadListRank {
  return { id, pinned, activityMs };
}

describe('sidebar thread list paging', () => {
  it('pages past 50, newest first, with a cursor that does not overlap', () => {
    const items = Array.from({ length: 60 }, (_, i) => rank(`t${String(i).padStart(2, '0')}`, i));
    const first = sliceThreadListPage(items, { limit: 50, cursor: null, rank: (item) => item });
    assert.equal(first.hasMore, true);
    assert.deepEqual(
      first.page.map((item) => item.id),
      Array.from({ length: 50 }, (_, i) => `t${String(59 - i).padStart(2, '0')}`),
    );
    const cursor = decodeThreadListCursor(first.nextCursor!);
    assert.deepEqual(cursor, first.page[first.page.length - 1]);
    const second = sliceThreadListPage(items, { limit: 50, cursor, rank: (item) => item });
    assert.equal(second.hasMore, false);
    assert.equal(second.nextCursor, null);
    const ids = [...first.page, ...second.page].map((item) => item.id);
    assert.equal(new Set(ids).size, 60);
    assert.deepEqual(ids.slice(50), ['t09', 't08', 't07', 't06', 't05', 't04', 't03', 't02', 't01', 't00']);
  });

  it('fifty pinned threads fill the first page; newer unpinned threads are the next page', () => {
    const pinned = Array.from({ length: 50 }, (_, i) => rank(`p${String(i).padStart(2, '0')}`, i, true));
    const fresh = [rank('u2', 1_000), rank('u1', 900), rank('u0', 800)];
    const first = sliceThreadListPage([...fresh, ...pinned], { limit: 50, cursor: null, rank: (item) => item });
    assert.equal(first.hasMore, true);
    assert.ok(first.page.every((item) => item.pinned));
    assert.deepEqual(
      first.page.map((item) => item.id),
      Array.from({ length: 50 }, (_, i) => `p${String(49 - i).padStart(2, '0')}`),
    );
    const second = sliceThreadListPage([...fresh, ...pinned], {
      limit: 50,
      cursor: decodeThreadListCursor(first.nextCursor!),
      rank: (item) => item,
    });
    assert.deepEqual(
      second.page.map((item) => item.id),
      ['u2', 'u1', 'u0'],
    );
    assert.equal(second.hasMore, false);
  });

  it('a search page can see a match older than the unfiltered first page', () => {
    const noise = Array.from({ length: 55 }, (_, i) => row(`n${i}`, i, { title: `noise ${i}` }));
    const needle = row('needle', -1, { title: 'Find the needle' });
    const all = [needle, ...noise];
    const unfiltered = sliceThreadListPage(all, { limit: 50, cursor: null, rank: threadListRankFromThread });
    assert.ok(!unfiltered.page.some((thread) => thread.id === 'needle'));
    const matches = all.filter((thread) => thread.title.toLowerCase().includes('needle'));
    const found = sliceThreadListPage(matches, { limit: 50, cursor: null, rank: threadListRankFromThread });
    assert.deepEqual(found.page.map((thread) => thread.id), ['needle']);
    assert.equal(found.hasMore, false);
  });

  it('rejects a cursor that is not one this list wrote', () => {
    assert.deepEqual(parseThreadListCursorParam(null), { ok: true, cursor: null });
    assert.deepEqual(parseThreadListCursorParam('  '), { ok: true, cursor: null });
    assert.deepEqual(parseThreadListCursorParam('nope'), { ok: false });
    assert.deepEqual(parseThreadListCursorParam('{"pinned":"yes","activityMs":1,"id":"t"}'), { ok: false });
    const encoded = encodeThreadListCursor({ pinned: false, activityMs: 5, id: 't1' });
    assert.deepEqual(parseThreadListCursorParam(encoded), { ok: true, cursor: { pinned: false, activityMs: 5, id: 't1' } });
  });

  it('refresh and append keep one row per thread, and the open thread stays reachable', () => {
    const older = Array.from({ length: 10 }, (_, i) => row(`o${i}`, i));
    const head = Array.from({ length: 50 }, (_, i) => row(`h${i}`, 100 + i));
    const loaded = mergeSidebarThreadList(head, older, 'append', null);
    const created = row('new', 10_000, { title: 'Just now' });
    const shifted = [created, ...head.slice(1)];
    const refreshed = mergeSidebarThreadList(loaded, shifted, 'refresh', null);
    const ids = refreshed.map((thread) => thread.id);
    assert.equal(new Set(ids).size, ids.length, 'refresh does not duplicate the new thread or the previous page');
    assert.equal(ids[0], 'new');
    assert.ok(ids.includes('o0') && ids.includes('h0'));
    assert.equal(ids.filter((id) => id === 'h49').length, 1);

    const open = row('ancient', -100, { title: 'Open' });
    const withOpen = mergeSidebarThreadList(refreshed, [], 'refresh', open);
    assert.equal(withOpen.filter((thread) => thread.id === 'ancient').length, 1);
    const again = mergeSidebarThreadList(withOpen, [open], 'append', open);
    assert.equal(again.filter((thread) => thread.id === 'ancient').length, 1);

    const overlap = mergeSidebarThreadList(head, [head[49]!, row('extra', 1)], 'append', null);
    assert.equal(overlap.filter((thread) => thread.id === head[49]!.id).length, 1);
    assert.ok(compareThreadListRank(threadListRankFromThread(created), threadListRankFromThread(head[0]!)) < 0);
  });
});

describe('sidebar thread list model', () => {
  function clientFor(threads: AssistantThread[]): AssistantThreadListClient & { calls: Array<Record<string, unknown>> } {
    const calls: Array<Record<string, unknown>> = [];
    return {
      calls,
      async listThreads(_agentKey, opts = {}) {
        calls.push({ ...opts });
        const query = (opts.q ?? '').trim().toLowerCase();
        const matching = query ? threads.filter((thread) => thread.title.toLowerCase().includes(query)) : threads;
        const cursor = opts.cursor ? decodeThreadListCursor(opts.cursor) : null;
        const sliced = sliceThreadListPage(matching, {
          limit: opts.limit ?? 50,
          cursor,
          rank: threadListRankFromThread,
        });
        const open = opts.open ? threads.find((thread) => thread.id === opts.open) ?? null : null;
        return {
          threads: sliced.page,
          hasMore: sliced.hasMore,
          nextCursor: sliced.nextCursor,
          openThread: open && !sliced.page.some((thread) => thread.id === open.id) ? open : null,
        };
      },
    };
  }

  it('loads past 50 without duplicates, including after a create and a refresh', async () => {
    const threads = Array.from({ length: 55 }, (_, i) => row(`t${String(i).padStart(2, '0')}`, i));
    const client = clientFor(threads);
    const model = new AssistantThreadListModel({ client, agentKey: 'alice', pageSize: 50 });
    await model.load();
    assert.equal(model.getState().threads.length, 50);
    assert.equal(model.getState().hasMore, true);
    assert.equal(model.getState().threads[0]!.id, 't54');
    await model.loadMore();
    const ids = model.getState().threads.map((thread) => thread.id);
    assert.equal(ids.length, 55);
    assert.equal(new Set(ids).size, 55);
    assert.equal(model.getState().hasMore, false);

    const created = row('new', 9_000, { title: 'Just now' });
    threads.push(created);
    model.noteCreated(created);
    assert.equal(model.getState().threads.filter((thread) => thread.id === 'new').length, 1);
    await model.load();
    const refreshed = model.getState().threads.map((thread) => thread.id);
    assert.equal(refreshed.filter((id) => id === 'new').length, 1);
    assert.equal(new Set(refreshed).size, refreshed.length);
    assert.ok(refreshed.includes('t00'), 'the already-loaded older page is kept');
    model.dispose();
  });

  it('search goes to the server and pages matches past the first page', async () => {
    const threads = [
      row('needle', 0, { title: 'Find the needle' }),
      ...Array.from({ length: 55 }, (_, i) => row(`n${i}`, i + 1, { title: `noise ${i}` })),
    ];
    const client = clientFor(threads);
    const model = new AssistantThreadListModel({ client, agentKey: 'alice', pageSize: 50 });
    await model.setQuery('NEEDLE');
    assert.equal(client.calls.at(-1)?.q, 'NEEDLE');
    assert.deepEqual(model.getState().threads.map((thread) => thread.id), ['needle']);
    await model.setQuery('noise');
    assert.equal(model.getState().threads.length, 50);
    assert.equal(model.getState().hasMore, true);
    await model.loadMore();
    const ids = model.getState().threads.map((thread) => thread.id);
    assert.equal(new Set(ids).size, 55);
    assert.ok(!ids.includes('needle'));
    assert.equal(client.calls.at(-1)?.q, 'noise');
    assert.equal(typeof client.calls.at(-1)?.cursor, 'string');
  });

  it('keeps the open thread when it is older than the loaded page', async () => {
    const threads = Array.from({ length: 55 }, (_, i) => row(`t${String(i).padStart(2, '0')}`, i));
    const client = clientFor(threads);
    const model = new AssistantThreadListModel({ client, agentKey: 'alice', openThreadId: 't00', pageSize: 50 });
    await model.load();
    assert.equal(client.calls[0]?.open, 't00');
    const ids = model.getState().threads.map((thread) => thread.id);
    assert.equal(ids.filter((id) => id === 't00').length, 1);
    assert.equal(ids.length, 51);
    await model.setOpenThreadId('t00');
    assert.equal(client.calls.length, 1, 'already loaded: no second request');
    await model.setOpenThreadId('t01');
    assert.ok(model.getState().threads.some((thread) => thread.id === 't01'));
    assert.equal(new Set(model.getState().threads.map((thread) => thread.id)).size, model.getState().threads.length);
  });
});
