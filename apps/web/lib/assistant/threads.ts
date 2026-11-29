import { randomUUID } from 'node:crypto';
import {
  chatResourceId,
  getChatSession,
  getOrCreateChatController,
  type TourbillonChatSession,
} from '@/lib/chat';
import { chatSessionId } from '@/lib/chat/session-id';
import { NextResponse } from 'next/server';
import { z } from 'zod';
import { chatErrorResponse } from '@/lib/chat/route-helpers';
import {
  ASSISTANT_MAX_PINS_PER_AGENT,
  listPinnedAssistantThreadIds,
  markAssistantThreadReadRow,
  pinAssistantThread,
  renameAssistantThreadRow,
  unpinAssistantThread,
  type PinScope,
  type ThreadScope,
} from '@/lib/assistant/thread-store';
import {
  ASSISTANT_THREAD_LIST_LIMIT,
  ASSISTANT_THREAD_READ_MESSAGE_KEY,
  checkAssistantThreadTitle,
  filterThreadsByTitle,
  isThreadUnread,
  type AssistantThread,
} from './sidebar';
import {
  ASSISTANT_THREAD_PAGE_SIZE,
  sliceThreadListPage,
  type ThreadListCursor,
  type ThreadListRank,
} from './sidebar/list';
import { initialTranscriptWindow, sliceTranscriptPage, type TranscriptPageQuery } from './transcript-page';

/**
 * UI-2: thread data for the assistant sidebar.
 * Threads live in Mastra memory under the company's free-chat resource (the same resource the
 * chat pane uses), so the sidebar shows the same conversations. The assistant view manages them
 * through its own session scope, so it never re-binds a chat-pane session.
 *
 * Only threads tagged to the agent (`metadata.agentId`) are offered: AG-UI refuses threads that
 * are not tagged to the agent, so the list never includes untagged threads.
 */
export const ASSISTANT_SESSION_SCOPE = 'assistant';
/**
 * Optional cap on rows examined (newest by update time). The sidebar list does not use it: pages
 * walk every in-scope thread. Pinned threads outside an explicit cap are still loaded by id.
 */
export const ASSISTANT_THREAD_SCAN_LIMIT = 200;
export const ASSISTANT_THREAD_DEFAULT_LIMIT = ASSISTANT_THREAD_LIST_LIMIT;
/** Tags written on every thread the assistant API creates (plus `agentId`); `contextType: 'free'` keeps it in the chat pane's free-chat list. */
export const ASSISTANT_THREAD_TAGS = { kind: 'chat', contextType: 'free' } as const;

/**
 * Thread title as accepted by the assistant API, using the rule shared with the sidebar
 * (`checkAssistantThreadTitle`): trimmed, 1–200 characters, no control, bidi or zero-width characters.
 */
export const assistantThreadTitleSchema = z.string().transform((raw, ctx) => {
  const checked = checkAssistantThreadTitle(raw);
  if (checked.ok) return checked.title;
  ctx.addIssue({ code: 'custom', message: checked.error });
  return z.NEVER;
});

export class AssistantThreadError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'AssistantThreadError';
  }
}

export function assistantErrorResponse(err: unknown): NextResponse {
  if (err instanceof AssistantThreadError) {
    return NextResponse.json({ error: err.message }, { status: err.status });
  }
  const res = chatErrorResponse(err);
  // Unexpected failures are logged server-side; storage error text is not returned to the client.
  if (res.status >= 500) return NextResponse.json({ error: 'Internal error' }, { status: res.status });
  return res;
}

type AgentLike = { id: string; companyId: string; status?: string | null };
type StoredThread = Awaited<ReturnType<TourbillonChatSession['thread']['list']>>[number];

export function assistantResourceId(companyId: string): string {
  return chatResourceId(companyId);
}

/** Archived agents keep their history readable; creating, renaming and pinning are refused. */
export function assertAgentWritable(agent: AgentLike): void {
  if (agent.status === 'archived') {
    throw new AssistantThreadError('Agent is archived; its threads are read-only', 409);
  }
}

export async function openAssistantSession<A extends AgentLike>(agent: A): Promise<TourbillonChatSession> {
  const controller = await getOrCreateChatController(agent as never);
  return getChatSession(controller, agent as never, {
    resourceId: assistantResourceId(agent.companyId),
    scope: ASSISTANT_SESSION_SCOPE,
    // Listing/renaming must not leave an empty "new thread" behind in the shared resource.
    createInitialThread: false,
  });
}

const metadataOf = (t: { metadata?: unknown }) => (t.metadata as Record<string, unknown> | undefined) ?? {};
const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : typeof d === 'string' ? d : null);
const time = (d: unknown) => (d instanceof Date ? d.getTime() : typeof d === 'string' ? Date.parse(d) || 0 : 0);

/** Only the agent's own threads (tagged `agentId`); untagged threads are never offered. */
export function isThreadVisibleToAgent(thread: { metadata?: unknown }, agentId: string): boolean {
  return metadataOf(thread).agentId === agentId;
}

/** In this company's free-chat resource and tagged to the agent. */
export function isAssistantThreadInScope(
  thread: { resourceId?: string | null; metadata?: unknown },
  agent: AgentLike,
): boolean {
  return thread.resourceId === assistantResourceId(agent.companyId) && isThreadVisibleToAgent(thread, agent.id);
}

const pinScope = (agent: AgentLike, viewerKey: string): PinScope => ({
  userKey: viewerKey,
  companyId: agent.companyId,
  agentId: agent.id,
});
const threadScope = (agent: AgentLike, threadId: string): ThreadScope => ({
  threadId,
  resourceId: assistantResourceId(agent.companyId),
  agentId: agent.id,
});

export async function toAssistantThread(
  session: TourbillonChatSession,
  thread: StoredThread,
  pinned: boolean,
): Promise<AssistantThread> {
  const metadata = metadataOf(thread);
  const [last] = await session.thread.listMessages({ threadId: thread.id, limit: 1 });
  const lastAt = last ? iso((last as { createdAt?: unknown }).createdAt) : null;
  return {
    id: thread.id,
    agentId: typeof metadata.agentId === 'string' && metadata.agentId ? metadata.agentId : null,
    title: thread.title ?? '',
    pinned,
    unread: isThreadUnread({
      lastMessageId: last?.id,
      lastMessageRole: (last as { role?: string } | undefined)?.role,
      readMessageId: metadata[ASSISTANT_THREAD_READ_MESSAGE_KEY],
    }),
    lastActivityAt: lastAt ?? iso(thread.createdAt),
    createdAt: iso(thread.createdAt),
    // List order key. One last message (limit 1) is read above; the transcript is not.
    updatedAt: iso(thread.updatedAt ?? thread.createdAt),
  };
}

export interface AssistantThreadListPage {
  threads: AssistantThread[];
  hasMore: boolean;
  nextCursor: string | null;
  /** The requested open thread when it is not already in `threads`. Null when it is in the page or out of scope. */
  openThread: AssistantThread | null;
}

const rowActivityMs = (thread: { updatedAt?: unknown; createdAt?: unknown }) => time(thread.updatedAt ?? thread.createdAt);

function rowRank(thread: StoredThread, pinned: boolean): ThreadListRank {
  return { id: thread.id, pinned, activityMs: rowActivityMs(thread) };
}

/**
 * One page of the agent's threads in this company's free-chat resource (newest first, pinned
 * ahead of unpinned). `cursor` is the previous page's last row; the next page starts strictly
 * after it. Only the page (and the open thread, when it is outside the page) reads a last
 * message — one message, not the transcript. An explicit `scanLimit` keeps the older "newest N
 * plus pins" cap for callers that pass it; the sidebar list does not.
 */
export async function listAssistantThreadPage(
  session: TourbillonChatSession,
  agent: AgentLike,
  opts: {
    viewerKey: string;
    query?: string | null;
    limit?: number;
    scanLimit?: number;
    cursor?: ThreadListCursor | null;
    openThreadId?: string | null;
  },
): Promise<AssistantThreadListPage> {
  const pinnedIds = await listPinnedAssistantThreadIds(pinScope(agent, opts.viewerKey));
  const pinnedSet = new Set(pinnedIds);

  const inScope = (await session.thread.list()).filter((t) => isAssistantThreadInScope(t, agent));
  let pool: StoredThread[];
  if (opts.scanLimit && opts.scanLimit > 0) {
    const scanned = [...inScope]
      .sort((a, b) => rowActivityMs(b) - rowActivityMs(a) || a.id.localeCompare(b.id))
      .slice(0, opts.scanLimit);
    const seen = new Set(scanned.map((t) => t.id));
    // Pinned threads are loaded by id, so they never fall out of an explicit newest-N scan.
    const pinned = (
      await Promise.all(pinnedIds.filter((id) => !seen.has(id)).map((threadId) => session.thread.getById({ threadId })))
    ).filter((t): t is StoredThread => !!t && isAssistantThreadInScope(t, agent));
    pool = [...scanned, ...pinned];
  } else {
    pool = inScope;
  }

  const matching = filterThreadsByTitle(pool.map((t) => ({ t, title: t.title ?? '' })), opts.query).map((x) => x.t);
  const limit = opts.limit && opts.limit > 0 ? opts.limit : ASSISTANT_THREAD_PAGE_SIZE;
  const sliced = sliceThreadListPage(matching, {
    limit,
    cursor: opts.cursor ?? null,
    rank: (thread) => rowRank(thread, pinnedSet.has(thread.id)),
  });
  const threads = await Promise.all(sliced.page.map((thread) => toAssistantThread(session, thread, pinnedSet.has(thread.id))));

  const wanted = opts.openThreadId ?? null;
  let openThread: AssistantThread | null = null;
  if (wanted && !threads.some((thread) => thread.id === wanted)) {
    const stored = await session.thread.getById({ threadId: wanted });
    if (stored && isAssistantThreadInScope(stored, agent)) {
      openThread = await toAssistantThread(session, stored, pinnedSet.has(stored.id));
    }
  }

  return { threads, hasMore: sliced.hasMore, nextCursor: sliced.nextCursor, openThread };
}

export async function listAssistantThreads(
  session: TourbillonChatSession,
  agent: AgentLike,
  opts: { viewerKey: string; query?: string | null; limit?: number; scanLimit?: number },
): Promise<AssistantThread[]> {
  const page = await listAssistantThreadPage(session, agent, opts);
  return page.threads;
}

/** The thread, if it is in this company's assistant resource and tagged to the agent; else 404. */
export async function requireAssistantThread(
  session: TourbillonChatSession,
  agent: AgentLike,
  threadId: string,
): Promise<StoredThread> {
  const thread = await session.thread.getById({ threadId });
  if (!thread || !isAssistantThreadInScope(thread, agent)) {
    throw new AssistantThreadError('Thread not found', 404);
  }
  return thread;
}

const notFound = () => new AssistantThreadError('Thread not found', 404);

export async function updateAssistantThread(
  session: TourbillonChatSession,
  agent: AgentLike,
  threadId: string,
  changes: { title?: string; pinned?: boolean; read?: boolean },
  viewerKey: string,
): Promise<AssistantThread> {
  await requireAssistantThread(session, agent, threadId);
  if (changes.title !== undefined || changes.pinned !== undefined) assertAgentWritable(agent);

  // Each change is one statement scoped to (thread, resource, agent): no read-modify-write.
  if (changes.title !== undefined) {
    if (!(await renameAssistantThreadRow(threadScope(agent, threadId), changes.title))) throw notFound();
  }
  if (changes.pinned === true) {
    if (!(await pinAssistantThread(pinScope(agent, viewerKey), threadId))) {
      throw new AssistantThreadError(`Pin limit reached (${ASSISTANT_MAX_PINS_PER_AGENT} threads per agent)`, 409);
    }
  } else if (changes.pinned === false) {
    await unpinAssistantThread(pinScope(agent, viewerKey), threadId);
  }
  if (changes.read) {
    const [last] = await session.thread.listMessages({ threadId, limit: 1 });
    if (last && !(await markAssistantThreadReadRow(threadScope(agent, threadId), last.id))) throw notFound();
  }

  const pinned = (await listPinnedAssistantThreadIds(pinScope(agent, viewerKey))).includes(threadId);
  return toAssistantThread(session, await requireAssistantThread(session, agent, threadId), pinned);
}

/** Session scope prefix for the one-off sessions that create assistant threads (see createAssistantThread). */
export const ASSISTANT_CREATE_SCOPE_PREFIX = 'assistant-create:';

/**
 * New thread tagged to the agent (`kind: 'chat'`, `contextType: 'free'`, `agentId`).
 *
 * The thread is created through a one-off session that starts on the new thread and is removed
 * afterwards, so creating a thread never moves an existing session (such as the shared assistant
 * session) off the thread it is on.
 */
export async function createAssistantThread(
  session: TourbillonChatSession,
  agent: AgentLike,
  opts: { title?: string } = {},
): Promise<AssistantThread> {
  assertAgentWritable(agent);
  const tags: Record<string, string> = { ...ASSISTANT_THREAD_TAGS, agentId: agent.id };
  const resourceId = assistantResourceId(agent.companyId);
  const threadId = randomUUID();
  const scope = `${ASSISTANT_CREATE_SCOPE_PREFIX}${threadId}`;
  const controller = await getOrCreateChatController(agent as never);
  try {
    // A session opened with a thread id that does not exist yet creates that thread and binds to it.
    const creator = await getChatSession(controller, agent as never, { resourceId, threadId, scope, tags });
    if (creator.thread.getId() !== threadId) throw new AssistantThreadError('Could not create the thread', 500);
    if (opts.title) await creator.thread.rename({ title: opts.title, pin: false });
    for (const [key, value] of Object.entries(tags)) {
      await creator.thread.setSettingOn({ threadId, key, value });
    }
  } finally {
    await controller.deleteSession({ sessionId: chatSessionId(resourceId, scope) }).catch(() => false);
  }
  return toAssistantThread(session, await requireAssistantThread(session, agent, threadId), false);
}

/** One of the agent's assistant threads (for opening a thread by id); 404 when out of scope. */
export async function getAssistantThread(
  session: TourbillonChatSession,
  agent: AgentLike,
  threadId: string,
  viewerKey: string,
): Promise<AssistantThread> {
  const thread = await requireAssistantThread(session, agent, threadId);
  const pinned = (await listPinnedAssistantThreadIds(pinScope(agent, viewerKey))).includes(threadId);
  return toAssistantThread(session, thread, pinned);
}

/** A stored message of an assistant thread, as GET …/threads/[threadId]/messages returns it. */
export interface AssistantThreadMessage {
  id: string;
  role: string;
  content: unknown;
  createdAt?: string;
  type?: string;
}

type RawStoredMessage = { id: string; role: string; content: unknown; createdAt?: unknown; type?: unknown };

/** Stored messages oldest first (creation time, then store order for ties). */
function oldestFirst(messages: RawStoredMessage[]): RawStoredMessage[] {
  return messages
    .map((m, index) => ({ m, index }))
    .sort((a, b) => time(a.m.createdAt) - time(b.m.createdAt) || a.index - b.index)
    .map(({ m }) => m);
}

function toAssistantThreadMessage(m: RawStoredMessage): AssistantThreadMessage {
  const createdAt = iso(m.createdAt);
  return {
    id: m.id,
    role: m.role,
    content: m.content,
    ...(createdAt ? { createdAt } : {}),
    ...(typeof m.type === 'string' ? { type: m.type } : {}),
  };
}

/**
 * P0 (agent switch): every persisted message of one of the agent's assistant threads, oldest first,
 * so the assistant chat can show the whole conversation when it opens (including turns written while
 * the user was on another agent). 404 when the thread is not the agent's (requireAssistantThread).
 * CHAT-PAGE-1: the chat itself now loads pages (listAssistantThreadMessagesPage); this full read is
 * kept for callers of the route without paging params.
 */
export async function listAssistantThreadMessages(
  session: TourbillonChatSession,
  agent: AgentLike,
  threadId: string,
): Promise<AssistantThreadMessage[]> {
  await requireAssistantThread(session, agent, threadId);
  const messages = (await session.thread.listMessages({ threadId })) as RawStoredMessage[];
  return oldestFirst(messages).map(toAssistantThreadMessage);
}

export interface AssistantThreadMessagePage {
  /** Oldest first. */
  messages: AssistantThreadMessage[];
  /** Older messages exist before this page. */
  hasMore: boolean;
}

/**
 * CHAT-PAGE-1: one page of an assistant thread's transcript: the newest `limit` messages, or the
 * `limit` messages strictly before the stored message `before`. Uses the session's newest-N read
 * (no schema change, no offset column): a `before` page reads a window of the newest messages that
 * doubles until it reaches past the cursor, then slices (lib/assistant/transcript-page.ts).
 * 404 when the thread is not the agent's; 400 when `before` is not a message of the thread.
 */
export async function listAssistantThreadMessagesPage(
  session: TourbillonChatSession,
  agent: AgentLike,
  threadId: string,
  query: TranscriptPageQuery,
): Promise<AssistantThreadMessagePage> {
  await requireAssistantThread(session, agent, threadId);
  for (let window = initialTranscriptWindow(query); ; window *= 2) {
    const raw = (await session.thread.listMessages({ threadId, limit: window })) as RawStoredMessage[];
    const slice = sliceTranscriptPage(oldestFirst(raw), {
      limit: query.limit,
      before: query.before,
      exhausted: raw.length < window,
    });
    if (!slice.complete) continue;
    if (!slice.found) throw new AssistantThreadError('Message not found in this thread', 400);
    return { messages: slice.messages.map(toAssistantThreadMessage), hasMore: slice.hasMore };
  }
}
