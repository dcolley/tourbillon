/**
 * S306-S4: one agent's sidebar thread payload — shared by the per-agent list
 * (`GET /api/assistant/agents/[agentId]/threads`) and the batch list
 * (`GET /api/assistant/threads?agentIds=…`), so both return the identical shape per agent.
 * The caller resolves (and so authorises) the agent first; nothing here widens the scope.
 */
import { AssistantThreadError, getAssistantThread, listAssistantThreadPage, openAssistantSession } from './threads';
import { assistantOmSummary, resolveActiveAssistantThread } from './active-thread';
import type { ThreadListCursor } from './sidebar/list';

type ResolvedAgent = Parameters<typeof resolveActiveAssistantThread>[1] & Parameters<typeof assistantOmSummary>[0];

/** `?limit=`: a positive integer, capped at 200; anything else → the default page. */
export function parseAssistantThreadsLimit(raw: string | null): number | undefined {
  const n = Number(raw);
  return Number.isInteger(n) && n > 0 ? Math.min(n, 200) : undefined;
}

/**
 * One page of an agent's sidebar threads. `cursor` continues after the previous page.
 * `openThread` is the requested thread, or the active thread, when that thread is not on this page
 * — so the conversation the user has open stays in the list. Search (`query`) does not pick an
 * initial thread.
 */
export async function loadAgentThreadsPayload(
  agent: ResolvedAgent,
  opts: {
    query?: string | null;
    limit?: number;
    viewerKey: string;
    cursor?: ThreadListCursor | null;
    openThreadId?: string | null;
  },
) {
  const session = await openAssistantSession(agent);
  const query = opts.query;
  const page = await listAssistantThreadPage(session, agent, {
    query,
    limit: opts.limit,
    viewerKey: opts.viewerKey,
    cursor: opts.cursor,
    openThreadId: opts.openThreadId,
  });
  const firstPage = !opts.cursor && !(query ?? '').trim();
  const initialThreadId = firstPage ? await resolveActiveAssistantThread(session, agent, page.threads) : null;
  let openThread = page.openThread;
  if (
    !opts.openThreadId &&
    initialThreadId &&
    !openThread &&
    !page.threads.some((thread) => thread.id === initialThreadId)
  ) {
    try {
      openThread = await getAssistantThread(session, agent, initialThreadId, opts.viewerKey);
    } catch (err) {
      if (!(err instanceof AssistantThreadError)) throw err;
    }
  }
  return {
    agentId: agent.id,
    threads: page.threads,
    hasMore: page.hasMore,
    nextCursor: page.nextCursor,
    openThread,
    initialThreadId,
    observationalMemory: await assistantOmSummary(agent),
  };
}
