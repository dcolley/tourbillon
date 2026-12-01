'use client';

/**
 * #165: the current agent's thread list (show more, server search). The agent rail stays in
 * sidebar.tsx; this module owns the list and talks to GET …/threads?cursor=&q=&open=.
 */
import * as React from 'react';
import { useSyncExternalStore } from 'react';
import { Button } from '@/components/ui/button';
import { assistantChatHref, createAssistantSidebarApi } from '@/lib/assistant/sidebar-api';
import type { AssistantThread } from '@/lib/assistant/sidebar';
import {
  AssistantThreadListModel,
  initialThreadListState,
  type AssistantThreadListClient,
  type AssistantThreadListState,
} from '@/lib/assistant/sidebar/list';

export interface AssistantSidebarThreadListViewProps {
  agentUrlKey: string;
  state: AssistantThreadListState;
  openThreadId: string | null;
  onQueryChange: (query: string) => void;
  onLoadMore: () => void;
  onRetry: () => void;
}

const titleOf = (thread: AssistantThread) => thread.title.trim() || 'New conversation';

/** Stateless list (tested with react-dom/server). */
export function AssistantSidebarThreadListView(props: AssistantSidebarThreadListViewProps) {
  const { state } = props;
  const showEmpty = state.status === 'ready' && state.threads.length === 0;
  return (
    <div className="mb-1 ml-4 flex flex-col gap-1" data-sidebar-thread-list>
      <input
        type="search"
        value={state.query}
        placeholder="Search threads"
        aria-label="Search this agent's threads"
        className="h-7 rounded-md border bg-transparent px-2 text-xs"
        onChange={(e) => props.onQueryChange(e.target.value)}
      />
      {state.status === 'loading' && state.threads.length === 0 ? (
        <p className="px-1 text-xs text-muted-foreground">Loading threads…</p>
      ) : null}
      {state.status === 'error' ? (
        <div role="alert" className="flex items-center justify-between gap-2 px-1 text-xs text-destructive">
          <span>{state.error ?? 'Could not load threads'}</span>
          <Button type="button" size="xs" variant="outline" onClick={props.onRetry}>
            Retry
          </Button>
        </div>
      ) : null}
      {showEmpty ? (
        <p className="px-1 text-xs text-muted-foreground">{state.query.trim() ? 'No matching threads' : 'No threads yet'}</p>
      ) : null}
      {state.threads.length > 0 ? (
        <ul className="flex flex-col gap-0.5">
          {state.threads.map((thread) => {
            const current = props.openThreadId === thread.id;
            return (
              <li key={thread.id} data-thread={thread.id} data-current={current ? 'true' : undefined}>
                <a
                  href={assistantChatHref(props.agentUrlKey, thread.id)}
                  className={`block truncate rounded px-1 py-0.5 text-xs ${current ? 'bg-muted font-medium' : 'hover:bg-muted/60'}`}
                  aria-current={current ? 'page' : undefined}
                >
                  {titleOf(thread)}
                </a>
              </li>
            );
          })}
        </ul>
      ) : null}
      {state.hasMore ? (
        <Button type="button" size="xs" variant="ghost" className="justify-start" disabled={state.loadingMore} onClick={props.onLoadMore}>
          {state.loadingMore ? 'Loading…' : 'Show more'}
        </Button>
      ) : null}
    </div>
  );
}

/** Loads and pages one agent's threads. Remount when the agent changes. */
export function AssistantSidebarThreadList({
  agentKey,
  openThreadId,
  client,
}: {
  agentKey: string;
  openThreadId: string | null;
  client?: AssistantThreadListClient;
}) {
  const [model] = React.useState(
    () => new AssistantThreadListModel({ client: client ?? createAssistantSidebarApi(), agentKey, openThreadId }),
  );
  React.useEffect(() => {
    void model.load();
    return () => model.dispose();
  }, [model]);
  const seenOpen = React.useRef(openThreadId);
  React.useEffect(() => {
    if (seenOpen.current === openThreadId) return;
    seenOpen.current = openThreadId;
    void model.setOpenThreadId(openThreadId);
  }, [model, openThreadId]);
  const state = useSyncExternalStore(model.subscribe, model.getState, () => initialThreadListState);
  return (
    <AssistantSidebarThreadListView
      agentUrlKey={agentKey}
      state={state}
      openThreadId={openThreadId}
      onQueryChange={(query) => void model.setQuery(query)}
      onLoadMore={() => void model.loadMore()}
      onRetry={() => void model.load()}
    />
  );
}
