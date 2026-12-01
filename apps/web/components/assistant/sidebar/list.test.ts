/**
 * #165: the sidebar thread list view. Show more, the open thread, and server search.
 * Rendered with react-dom/server (the repo has no DOM test library).
 */
import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AssistantThread } from '@/lib/assistant/sidebar';
import { initialThreadListState, type AssistantThreadListState } from '@/lib/assistant/sidebar/list';

type View = typeof import('./list').AssistantSidebarThreadListView;
let AssistantSidebarThreadListView: View;

before(async () => {
  (globalThis as { React?: typeof React }).React = React;
  ({ AssistantSidebarThreadListView } = await import('./list'));
});

const thread = (id: string, title: string): AssistantThread => ({
  id,
  agentId: 'agent-a',
  title,
  pinned: false,
  unread: false,
  lastActivityAt: null,
  createdAt: null,
});

function render(over: Partial<AssistantThreadListState> = {}, openThreadId: string | null = 't1') {
  const calls: string[] = [];
  const state: AssistantThreadListState = { ...initialThreadListState, status: 'ready', ...over };
  const html = renderToStaticMarkup(
    React.createElement(AssistantSidebarThreadListView, {
      agentUrlKey: 'alice',
      state,
      openThreadId,
      onQueryChange: () => calls.push('search'),
      onLoadMore: () => calls.push('more'),
      onRetry: () => calls.push('retry'),
    }),
  );
  return { html, calls, state };
}

describe('assistant sidebar thread list view', () => {
  it('shows the open thread and Show more only when another page exists', () => {
    const more = render({
      threads: [thread('t1', 'Current'), thread('t2', 'Older')],
      hasMore: true,
    });
    assert.match(more.html, /data-sidebar-thread-list/);
    assert.match(more.html, /data-thread="t1" data-current="true"/);
    assert.match(more.html, /href="\/assistant\/alice\/t2"/);
    assert.match(more.html, />Show more</);
    assert.doesNotMatch(more.html, /Loading…/);

    const done = render({ threads: [thread('t1', 'Current')], hasMore: false });
    assert.doesNotMatch(done.html, /Show more/);
    assert.match(done.html, /aria-label="Search this agent(?:'|&#x27;)s threads"/);
  });

  it('empty, loading, and error states stay in the list', () => {
    assert.match(render({ threads: [], query: '' }).html, /No threads yet/);
    assert.match(render({ threads: [], query: 'plan' }).html, /No matching threads/);
    assert.match(render({ status: 'loading', threads: [] }).html, /Loading threads…/);
    const failed = render({ status: 'error', error: 'Could not load threads', threads: [] });
    assert.match(failed.html, /role="alert"/);
    assert.match(failed.html, /Could not load threads/);
    assert.match(failed.html, />Retry</);
  });
});
