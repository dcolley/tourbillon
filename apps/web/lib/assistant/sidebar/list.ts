/**
 * Sidebar thread list (#165).
 *
 * One agent's threads, company-scoped by the caller, newest first (pinned threads stay ahead of
 * unpinned ones, matching the list the sidebar already showed). Pages are a stable keyset: the
 * cursor is the last row of the page, and the next page is strictly after it, so a thread created
 * at the top does not shift the next page into duplicates. The open thread is merged back in when
 * it falls outside the loaded pages. This module never reads a transcript — callers map a page
 * only after it has been sliced.
 */
import { ASSISTANT_THREAD_LIST_LIMIT, type AssistantThread } from '../sidebar';

/** Default page size. The historical cap stays the page size; older threads are the next pages. */
export const ASSISTANT_THREAD_PAGE_SIZE = ASSISTANT_THREAD_LIST_LIMIT;

export interface ThreadListRank {
  id: string;
  pinned: boolean;
  /** Epoch ms of the list order key (thread updatedAt, else createdAt). Newer is first. */
  activityMs: number;
}

export type ThreadListCursor = ThreadListRank;

/**
 * Pinned first, then newest activity, then id. A positive result means `a` comes after `b`.
 */
export function compareThreadListRank(a: ThreadListRank, b: ThreadListRank): number {
  if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
  if (a.activityMs !== b.activityMs) return b.activityMs - a.activityMs;
  return a.id.localeCompare(b.id);
}

/** Rank a sidebar thread the same way the API orders the page (updatedAt, else activity, else created). */
export function threadListRankFromThread(
  thread: Pick<AssistantThread, 'id' | 'pinned' | 'lastActivityAt' | 'createdAt'> & { updatedAt?: string | null },
): ThreadListRank {
  const raw = thread.updatedAt ?? thread.lastActivityAt ?? thread.createdAt ?? '';
  const activityMs = Date.parse(raw);
  return { id: thread.id, pinned: thread.pinned, activityMs: Number.isFinite(activityMs) ? activityMs : 0 };
}

export function encodeThreadListCursor(cursor: ThreadListCursor): string {
  return JSON.stringify({ pinned: cursor.pinned, activityMs: cursor.activityMs, id: cursor.id });
}

/** `null` when `raw` is not a cursor this module wrote. */
export function decodeThreadListCursor(raw: string): ThreadListCursor | null {
  try {
    const parsed = JSON.parse(raw) as Partial<ThreadListCursor> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.pinned !== 'boolean') return null;
    if (typeof parsed.activityMs !== 'number' || !Number.isFinite(parsed.activityMs)) return null;
    if (typeof parsed.id !== 'string' || parsed.id.length === 0 || parsed.id.length > 200) return null;
    return { pinned: parsed.pinned, activityMs: parsed.activityMs, id: parsed.id };
  } catch {
    return null;
  }
}

/** Missing cursor → first page. A present cursor that does not decode → reject (400 at the route). */
export function parseThreadListCursorParam(
  raw: string | null,
): { ok: true; cursor: ThreadListCursor | null } | { ok: false } {
  if (raw === null || raw.trim() === '') return { ok: true, cursor: null };
  const cursor = decodeThreadListCursor(raw.trim());
  return cursor ? { ok: true, cursor } : { ok: false };
}

export function sliceThreadListPage<T>(
  items: readonly T[],
  opts: { limit: number; cursor: ThreadListCursor | null; rank: (item: T) => ThreadListRank },
): { page: T[]; hasMore: boolean; nextCursor: string | null } {
  const ordered = [...items].sort((a, b) => compareThreadListRank(opts.rank(a), opts.rank(b)));
  let start = 0;
  if (opts.cursor) {
    const after = ordered.findIndex((item) => compareThreadListRank(opts.rank(item), opts.cursor!) > 0);
    start = after < 0 ? ordered.length : after;
  }
  const limit = Math.max(0, opts.limit);
  const page = ordered.slice(start, start + limit);
  const hasMore = start + limit < ordered.length;
  const last = page[page.length - 1];
  return {
    page,
    hasMore,
    nextCursor: hasMore && last ? encodeThreadListCursor(opts.rank(last)) : null,
  };
}

/**
 * Join a page onto the threads already shown.
 * - `refresh` replaces the head with the new page and keeps rows strictly older than that page
 *   (a later page the user already loaded). Rows that moved into the page are updated, not copied.
 * - `append` adds the next page. An overlapping id (a create that shifted an offset page) is kept
 *   once, using the page's copy.
 * `openThread` is inserted when the loaded pages do not contain it, and never twice.
 */
export function mergeSidebarThreadList(
  existing: readonly AssistantThread[],
  page: readonly AssistantThread[],
  mode: 'refresh' | 'append',
  openThread: AssistantThread | null,
): AssistantThread[] {
  const byId = new Map<string, AssistantThread>();
  if (mode === 'append') {
    for (const thread of existing) byId.set(thread.id, thread);
    for (const thread of page) byId.set(thread.id, thread);
  } else {
    // The boundary is the oldest row on the page (the page is newest-first, but don't trust
    // array position). Rows strictly older than that stay; rows the page now covers are replaced.
    let boundary: ThreadListRank | null = null;
    for (const thread of page) {
      byId.set(thread.id, thread);
      const rank = threadListRankFromThread(thread);
      if (!boundary || compareThreadListRank(rank, boundary) > 0) boundary = rank;
    }
    for (const thread of existing) {
      if (byId.has(thread.id)) continue;
      if (!boundary || compareThreadListRank(threadListRankFromThread(thread), boundary) > 0) {
        byId.set(thread.id, thread);
      }
    }
  }
  if (openThread && !byId.has(openThread.id)) byId.set(openThread.id, openThread);
  return [...byId.values()].sort((a, b) => compareThreadListRank(threadListRankFromThread(a), threadListRankFromThread(b)));
}

export interface AssistantThreadListPageResponse {
  threads: AssistantThread[];
  hasMore?: boolean;
  nextCursor?: string | null;
  /** Set when the open (or active) thread is outside this page. Already-in-page threads are omitted. */
  openThread?: AssistantThread | null;
}

export interface AssistantThreadListClient {
  listThreads(
    agentKey: string,
    opts?: { q?: string; limit?: number; cursor?: string; open?: string },
  ): Promise<AssistantThreadListPageResponse>;
}

export interface AssistantThreadListState {
  status: 'idle' | 'loading' | 'ready' | 'error';
  threads: AssistantThread[];
  hasMore: boolean;
  nextCursor: string | null;
  query: string;
  error: string | null;
  loadingMore: boolean;
}

export const initialThreadListState: AssistantThreadListState = {
  status: 'idle',
  threads: [],
  hasMore: false,
  nextCursor: null,
  query: '',
  error: null,
  loadingMore: false,
};

const errorMessage = (err: unknown) => (err instanceof Error && err.message ? err.message : 'Could not load threads');

/**
 * One agent's sidebar list: first page, load-more, search, refresh, and a locally noted new thread.
 * Fetches go through `client` (the sidebar list API). A newer request wins; a disposed model drops
 * late results.
 */
export class AssistantThreadListModel {
  private state: AssistantThreadListState = initialThreadListState;
  private listeners = new Set<() => void>();
  private disposed = false;
  private token = 0;
  /** Threads added locally (a create) until a response contains them, so a refresh cannot drop or duplicate them. */
  private noted = new Map<string, AssistantThread>();
  private openThreadId: string | null;
  private readonly agentKey: string;
  private readonly client: AssistantThreadListClient;
  private readonly pageSize: number;

  constructor(opts: { client: AssistantThreadListClient; agentKey: string; openThreadId?: string | null; pageSize?: number }) {
    this.client = opts.client;
    this.agentKey = opts.agentKey;
    this.openThreadId = opts.openThreadId ?? null;
    this.pageSize = opts.pageSize ?? ASSISTANT_THREAD_PAGE_SIZE;
  }

  getState = (): AssistantThreadListState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  dispose() {
    this.disposed = true;
    this.token++;
  }

  private update(fn: (state: AssistantThreadListState) => AssistantThreadListState) {
    if (this.disposed) return;
    this.state = fn(this.state);
    for (const listener of [...this.listeners]) listener();
  }

  /** First page, or a refresh of the head that keeps older loaded pages and the open thread. */
  async load(): Promise<void> {
    const live = this.begin();
    const base = this.state.status === 'ready' ? this.state.threads : [];
    await this.fetchPage(live, { mode: 'refresh', cursor: null, base });
  }

  /** Next page for the current query. No-op when nothing follows or a page is already loading. */
  async loadMore(): Promise<void> {
    const cursor = this.state.nextCursor;
    if (!this.state.hasMore || !cursor || this.state.loadingMore || this.state.status === 'loading') return;
    const live = this.begin();
    await this.fetchPage(live, { mode: 'append', cursor, base: this.state.threads });
  }

  /** Server search (`?q=`). Replaces the list so matches past the first page are not hidden by it. */
  async setQuery(query: string): Promise<void> {
    const live = this.begin();
    this.update((state) => ({ ...state, query, threads: [], hasMore: false, nextCursor: null, status: 'loading', error: null }));
    await this.fetchPage(live, { mode: 'refresh', cursor: null, base: [] });
  }

  /**
   * The thread the user has open. When it is not already loaded, refresh the head so the API can
   * return it as `openThread` without dropping pages already loaded.
   */
  async setOpenThreadId(threadId: string | null): Promise<void> {
    if (threadId === this.openThreadId) return;
    this.openThreadId = threadId;
    if (this.state.status !== 'ready') return;
    if (threadId && this.state.threads.some((thread) => thread.id === threadId)) return;
    await this.load();
  }

  /** A thread just created for this agent. One row, even if a refresh is already holding it. */
  noteCreated(thread: AssistantThread) {
    this.noted.set(thread.id, thread);
    this.update((state) => ({
      ...state,
      status: state.status === 'idle' ? 'ready' : state.status,
      threads: mergeSidebarThreadList(state.threads, [thread], 'append', null),
    }));
  }

  private begin(): () => boolean {
    const token = ++this.token;
    return () => token === this.token && !this.disposed;
  }

  private async fetchPage(
    live: () => boolean,
    opts: { mode: 'refresh' | 'append'; cursor: string | null; base: readonly AssistantThread[] },
  ) {
    if (opts.mode === 'append') this.update((state) => ({ ...state, loadingMore: true, error: null }));
    else this.update((state) => ({ ...state, status: 'loading', error: null }));
    const query = this.state.query;
    try {
      const res = await this.client.listThreads(this.agentKey, {
        limit: this.pageSize,
        ...(query.trim() ? { q: query } : {}),
        ...(opts.cursor ? { cursor: opts.cursor } : {}),
        ...(this.openThreadId ? { open: this.openThreadId } : {}),
      });
      if (!live()) return;
      const openThread = res.openThread ?? null;
      const pageIds = new Set(res.threads.map((thread) => thread.id));
      if (openThread) pageIds.add(openThread.id);
      for (const id of [...this.noted.keys()]) if (pageIds.has(id)) this.noted.delete(id);
      // A search page is only matches. A noted new thread stays on the unfiltered list.
      const noted = query.trim() ? [] : [...this.noted.values()];
      this.update((state) => ({
        ...state,
        status: 'ready',
        loadingMore: false,
        error: null,
        threads: mergeSidebarThreadList(
          mergeSidebarThreadList(opts.base, res.threads, opts.mode, openThread),
          noted,
          'append',
          null,
        ),
        hasMore: res.hasMore === true,
        nextCursor: res.nextCursor ?? null,
      }));
    } catch (err) {
      if (!live()) return;
      this.update((state) => ({
        ...state,
        status: opts.mode === 'append' || state.threads.length ? 'ready' : 'error',
        loadingMore: false,
        error: errorMessage(err),
      }));
    }
  }
}
