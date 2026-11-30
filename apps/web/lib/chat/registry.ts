import { db, agents, companies, type Agent, type Company } from '@tourbillon/db';
// Relative import avoids Next resolving `@tourbillon/mastra/chat` through the package
// main barrel (`index.ts`), which previously pulled harness-event-writer into the web graph.
import {
  createChatController,
  createChatAgentWithSkills,
  buildChatResourceId,
  buildChatControllerId,
  createHeartbeatRuntimeContext,
  chatModelOverrideKey,
  type AgentController,
  type ChatModelOverrideOptions,
  type ChatControllerState,
  type ChatResourceContext,
  type Session,
} from '../../../../packages/mastra/src/chat';
import { parseCompanySettings, type AgentRuntimeConfig } from '@tourbillon/shared';
import { and, eq } from 'drizzle-orm';
import { hasExplicitChatModel, resolveChatModelOptions, buildChatControllerOptions } from './concierge-model';
import type { ChatRequestUser } from './request-user';
import { getActiveCompany } from '@/lib/company';
import { buildChatScopedApiKey, validateChatToken } from '@/lib/auth/chat-token';
import { chatSessionIdForAgent } from '@tourbillon/shared/agent-token';
import type { PersistSignalAgent } from '../../../../packages/mastra/src/concierge-signal';
import { ASSISTANT_THREAD_METADATA_KEYS } from '@/lib/assistant/sidebar';
import { retireWidgetOwnersOfController } from '@/lib/agui/widget-owners';
import { trackInFlightUserTurns } from '@/lib/chat/steer-preserving-turn';
import { chatSessionId } from './session-id';

export { chatSessionId };

/** #110: re-mint chat tokens with less than this many seconds left. */
const CHAT_TOKEN_REFRESH_SEC = 60 * 60;

export type TourbillonChatController = AgentController<ChatControllerState>;
export type TourbillonChatSession = Session<ChatControllerState>;

const globalForChat = globalThis as unknown as {
  tourbillonChatControllers?: Map<string, Promise<TourbillonChatController>>;
  tourbillonChatAgents?: Map<string, Promise<PersistSignalAgent>>;
  tourbillonChatApiKeys?: Map<string, string>;
};

/**
 * A dropped controller's sessions can no longer be reached (every request uses the cached one), so
 * runs parked on its sessions' widgets are aborted and their owners count as gone (WID-1).
 */
function retireDroppedController(pending: Promise<TourbillonChatController>): void {
  pending.then(
    (controller) => {
      retireWidgetOwnersOfController(controller);
    },
    () => {},
  );
}

/** Bust in-process controller cache (HMR / workspace requirement changes). */
export function clearChatControllerCache(): void {
  const cache = globalForChat.tourbillonChatControllers;
  if (!cache) return;
  for (const pending of cache.values()) retireDroppedController(pending);
  cache.clear();
}

/** Drop persist-path Agents cached per agent id. The certification suite builds a new pair per fixture. */
export function clearChatAgentCache(): void {
  globalForChat.tourbillonChatAgents?.clear();
}

/**
 * Invalidate all cached chat controllers for a specific agent.
 * Called after agent model/provider settings change so the next chat uses fresh config.
 */
export function invalidateChatControllerForAgent(agentId: string): void {
  const cache = controllerCache();
  const keysToDelete: string[] = [];
  for (const key of cache.keys()) {
    if (key.startsWith(`tourbillon-chat-${agentId}`)) {
      keysToDelete.push(key);
    }
  }
  for (const key of keysToDelete) {
    const pending = cache.get(key);
    cache.delete(key);
    if (pending) retireDroppedController(pending);
  }
  // TB-363 FIX2 (N-1): the persist-path Agent pool is the SAME agent identity — a cached
  // PersistSignalAgent freezes the row (assignedSkills/runtimeConfig) and the company
  // options at build time. Archiving an agent or changing its model/provider config must
  // drop it too, or the notice persist path keeps using the stale build.
  globalForChat.tourbillonChatAgents?.delete(String(agentId));
}

/**
 * ASYNC-0 (Slice B): the agent's chat controllers that are already built in this process (the default
 * one and any CHAT-5 model-override ones). Never builds one; a controller that failed to build is skipped.
 */
export async function listCachedChatControllersForAgent(agentId: string): Promise<TourbillonChatController[]> {
  const base = chatControllerCacheKey(agentId);
  const pending = [...controllerCache().entries()]
    .filter(([key]) => key === base || key.startsWith(`${base}::`))
    .map(([, p]) => p.catch(() => null));
  return (await Promise.all(pending)).filter((c): c is TourbillonChatController => c !== null);
}

function controllerCache(): Map<string, Promise<TourbillonChatController>> {
  if (!globalForChat.tourbillonChatControllers) {
    globalForChat.tourbillonChatControllers = new Map();
  }
  return globalForChat.tourbillonChatControllers;
}

// Drop cached controllers on module reload so workspace/config changes take effect in dev.
clearChatControllerCache();

function apiKeyCache(): Map<string, string> {
  if (!globalForChat.tourbillonChatApiKeys) {
    globalForChat.tourbillonChatApiKeys = new Map();
  }
  return globalForChat.tourbillonChatApiKeys;
}

export function chatResourceId(
  companyId: string,
  context: ChatResourceContext = {},
): string {
  return buildChatResourceId(companyId, context);
}

export function chatControllerCacheKey(agentId: string, modelId?: string): string {
  return buildChatControllerId(agentId, modelId);
}

export function chatControllerId(agentId: string, modelId?: string): string {
  return buildChatControllerId(agentId, modelId);
}

export function chatContextFromTags(
  tags?: Record<string, string> | null,
): ChatResourceContext {
  return {
    contextType: tags?.contextType ?? 'free',
    contextId: tags?.contextId,
  };
}

/** Resolve agent by UUID or urlKey within the active company. */
export async function resolveChatAgent(agentKey: string): Promise<Agent> {
  const company = await getActiveCompany();
  const key = agentKey.trim();
  if (!key) throw new ChatAgentError('Agent id is required', 400);

  const byId = await db.query.agents.findFirst({
    where: and(eq(agents.id, key), eq(agents.companyId, company.id)),
  });
  if (byId) return byId;

  const byUrlKey = await db.query.agents.findFirst({
    where: and(eq(agents.urlKey, key), eq(agents.companyId, company.id)),
  });
  if (byUrlKey) return byUrlKey;

  throw new ChatAgentError('Agent not found', 404);
}

export class ChatAgentError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
    this.name = 'ChatAgentError';
  }
}

/**
 * Lazy per-agent (optional model override) AgentController in the Next.js process.
 * Controllers are long-lived across chat requests (not destroyed after each message).
 * CHAT-5: a thread's model choice (model, provider, effort) gets its own controller, keyed by
 * chatModelOverrideKey; a model-only override keeps the existing key.
 * CONCIERGE-MODEL-1: without an explicit override the company's concierge model (when set and
 * its provider is on) becomes the chat model. Resolved per request and part of the cache key,
 * so changing or clearing the company setting (or switching the provider off) takes effect on
 * the next request instead of reusing a controller built for the old model.
 */
export async function getOrCreateChatController(
  agentRecord: Agent,
  opts?: ChatModelOverrideOptions,
): Promise<TourbillonChatController> {
  const cache = controllerCache();

  // CONCIERGE-MODEL-1: an explicit override (thread choice or `?modelId=`) wins; otherwise a
  // configured company pair is applied when its provider is available (disabled or missing
  // provider → the agent's own model, never a silent third provider or a refusal).
  let company: Company | undefined;
  let modelOpts = opts;
  if (!hasExplicitChatModel(opts)) {
    company = await db.query.companies.findFirst({
      where: eq(companies.id, agentRecord.companyId),
    });
    modelOpts = await resolveChatModelOptions(
      agentRecord.companyId,
      parseCompanySettings(company?.settings),
      opts,
    );
  }

  const cacheKey = chatControllerCacheKey(agentRecord.id, chatModelOverrideKey(modelOpts));
  const existing = cache.get(cacheKey);
  if (existing) return existing;

  const pending = (async () => {
    const companyRow =
      company ??
      (await db.query.companies.findFirst({
        where: eq(companies.id, agentRecord.companyId),
      }));
    const controller = await createChatController(agentRecord, buildChatControllerOptions(companyRow, modelOpts));
    await controller.init();
    return controller;
  })();

  cache.set(cacheKey, pending);
  try {
    return await pending;
  } catch (err) {
    cache.delete(cacheKey);
    throw err;
  }
}

/**
 * TB-363 (MUST-4, PM Q1): cached chat Agent for the persist-without-wake notice path.
 * Mastra's AgentController SESSION cannot express `ifIdle.behavior: 'persist'` (its
 * queueSignal option bag drops ifIdle — agent-controller-…js:5723), but the PUBLIC
 * Agent-level `Agent.sendSignal(signal, target)` honours `ifIdle.behavior` (agent/agent.d.ts:1474). This builds
 * the SAME Agent the chat controller gets (createChatAgentWithSkills is the controller's own
 * factory, chat-controller.ts:454) and caches it per agent id. The model wiring is irrelevant
 * on the persist path (no run starts); memory/storage are the shared chat PostgresStore, so
 * the signal row lands exactly where the transcript reads it.
 */
export async function getOrCreateChatAgent(agentRecord: Agent): Promise<PersistSignalAgent> {
  let cache = globalForChat.tourbillonChatAgents;
  if (!cache) {
    cache = new Map();
    globalForChat.tourbillonChatAgents = cache;
  }
  const key = String(agentRecord.id);
  const existing = cache.get(key);
  if (existing) return existing;
  const pending = (async () => {
    // The bridge hands us its minimal TaskProgressAgentRecord; assembly needs the FULL row
    // (assignedSkills, runtimeConfig, ...). Re-resolve by id — same source as resolveChatAgent.
    const agentRow = await db.query.agents.findFirst({ where: eq(agents.id, agentRecord.id) });
    if (!agentRow) throw new Error(`chat agent row missing for persist path (agent ${agentRecord.id})`);
    const companyRow = await db.query.companies.findFirst({
      where: eq(companies.id, agentRow.companyId),
    });
    return (await createChatAgentWithSkills(
      agentRow,
      buildChatControllerOptions(companyRow ?? undefined, undefined),
    )) as unknown as PersistSignalAgent;
  })();
  cache.set(key, pending);
  try {
    return await pending;
  } catch (err) {
    cache.delete(key);
    throw err;
  }
}

/**
 * Chat API key for tool calls for this agent.
 * #110: tokens are signed and short-lived (CHAT_TOKEN_TTL_SEC), so the cached key is re-minted
 * once it has less than CHAT_TOKEN_REFRESH_SEC left. Every chat request builds a fresh request
 * context, so a turn always starts with at least that much validity.
 * Throws AgentTokenConfigError when TOURBILLON_AGENT_TOKEN_SECRET is not configured.
 */
export function getOrCreateChatApiKey(agentRecord: Agent): string {
  const cache = apiKeyCache();
  const existing = cache.get(agentRecord.id);
  const claims = existing ? validateChatToken(existing) : null;
  if (
    existing &&
    claims &&
    claims.companyId === agentRecord.companyId &&
    claims.exp - Math.floor(Date.now() / 1000) > CHAT_TOKEN_REFRESH_SEC
  ) {
    return existing;
  }
  const key = buildChatScopedApiKey(
    chatSessionIdForAgent(agentRecord.id),
    agentRecord.id,
    agentRecord.companyId,
  );
  cache.set(agentRecord.id, key);
  return key;
}

export function createChatRequestContext(
  agentRecord: Agent,
  opts?: { threadId?: string | null; requestingUser?: ChatRequestUser | null },
) {
  const apiKey = getOrCreateChatApiKey(agentRecord);
  return createHeartbeatRuntimeContext({
    apiKey,
    runId: `chat-${agentRecord.id}`,
    agentId: agentRecord.id,
    companyId: agentRecord.companyId,
    jobId: `chat-${agentRecord.id}`,
    // TASK-1: audit context for the private chat task list (source_thread_id + requestedBy).
    threadId: opts?.threadId ?? undefined,
    requestingUserId: opts?.requestingUser?.userId,
    requestingUserDisplayName: opts?.requestingUser?.displayName,
    agentRuntimeConfig: agentRecord.runtimeConfig as AgentRuntimeConfig,
    agentAdapterConfig: agentRecord.adapterConfig,
  }) as ReturnType<typeof createHeartbeatRuntimeContext> & { get: (key: string) => unknown };
}

export async function getChatSession(
  controller: TourbillonChatController,
  agentRecord: Agent,
  opts?: {
    resourceId?: string;
    threadId?: string;
    tags?: Record<string, string>;
    scope?: string;
    /** false: do not create an empty thread when the session has none to bind (default: create). */
    createInitialThread?: boolean;
  },
): Promise<TourbillonChatSession> {
  const resourceId =
    opts?.resourceId ??
    chatResourceId(agentRecord.companyId, chatContextFromTags(opts?.tags));
  // Session context stays thread-less. Task wakes pass their own origin thread
  // through taskWakeRequestContext; stamping the session thread here would mark
  // tasks created after Clear chat with the previous thread (MUST-I).
  const requestContext = createChatRequestContext(agentRecord);
  const session = await controller.createSession({
    resourceId,
    id: chatSessionId(resourceId, opts?.scope),
    ownerId: controller.id,
    tags: opts?.tags,
    threadId: opts?.threadId,
    requestContext: requestContext as never,
    ...(opts?.createInitialThread === false ? { createInitialThread: false } : {}),
  });
  // STEER-1: a steer needs the user turn of the run it interrupts (idempotent per session).
  trackInFlightUserTurns(session);
  return session;
}

/** Reserved Mastra thread metadata keys — not used as UI/context tags. */
export function isReservedThreadMetadataKey(key: string): boolean {
  return (
    key === 'currentModelId' ||
    key === 'currentModeId' ||
    key === 'observerModelId' ||
    key === 'reflectorModelId' ||
    key === 'observationThreshold' ||
    key === 'reflectionThreshold' ||
    key === 'tokenUsage' ||
    ASSISTANT_THREAD_METADATA_KEYS.includes(key) ||
    key.startsWith('modeModelId_')
  );
}

export function extractThreadTags(metadata: unknown): Record<string, string> {
  const bag = (metadata as Record<string, unknown> | undefined) ?? {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(bag)) {
    if (typeof value === 'string' && !isReservedThreadMetadataKey(key)) {
      result[key] = value;
    }
  }
  return result;
}
