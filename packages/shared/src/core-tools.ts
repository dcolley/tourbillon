import type { AgentRuntimeConfig } from './types';

/**
 * Always-on heartbeat tools for every role. These cover the control-plane
 * procedure (orient, inbox, checkout, context, comments, update, subtask)
 * plus skill and tool discovery. Everything else is loaded on demand.
 *
 * Role extras are the tools that role's empty-inbox / planning path names
 * in the control-plane skill, so a typical wake does not pay a discovery
 * round-trip before the first useful action.
 */
export const SHARED_HEARTBEAT_CORE_TOOL_IDS = [
  'getDateTime',
  'getIdentity',
  'getInbox',
  'checkoutIssue',
  'getHeartbeatContext',
  'getComments',
  'updateIssue',
  'createSubtask',
  'search',
  'listSkills',
  'getSkill',
  'listTools',
  'getToolDetails',
] as const;

const PLANNER_CORE_TOOL_IDS = [
  'listGoals',
  'getGoalDetail',
  'listProjects',
  'getProjectDetail',
  'createIssue',
] as const;

/** Default always-on tool ids per role. Override with runtimeConfig.coreTools. */
export const ROLE_DEFAULT_CORE_TOOL_IDS: Record<string, readonly string[]> = {
  ceo: [...SHARED_HEARTBEAT_CORE_TOOL_IDS, ...PLANNER_CORE_TOOL_IDS, 'listAgents'],
  cto: [...SHARED_HEARTBEAT_CORE_TOOL_IDS, ...PLANNER_CORE_TOOL_IDS],
  pm: [...SHARED_HEARTBEAT_CORE_TOOL_IDS, ...PLANNER_CORE_TOOL_IDS, 'listAgents'],
  engineer: [...SHARED_HEARTBEAT_CORE_TOOL_IDS],
  qa: [...SHARED_HEARTBEAT_CORE_TOOL_IDS],
  designer: [...SHARED_HEARTBEAT_CORE_TOOL_IDS],
  custom: [...SHARED_HEARTBEAT_CORE_TOOL_IDS],
};

/** Chat task-list tools stay always-on in dashboard chat and Run Task wakes. */
export const CHAT_CORE_TOOL_IDS = [
  'listMyTasks',
  'getMyTask',
  'addMyTask',
  'updateMyTask',
  'completeMyTask',
  'cancelMyTask',
  'pauseMyTask',
  'prioritizeMyTask',
] as const;

export interface CoreToolsAgentLike {
  role: string;
  runtimeConfig?: AgentRuntimeConfig | null;
}

function uniqueSorted(ids: Iterable<string>): string[] {
  return [...new Set([...ids].filter((id) => id.trim().length > 0))].sort((a, b) => a.localeCompare(b));
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string');
}

/**
 * runtimeConfig.coreTools replaces the role default only when it is an array of
 * strings. Any other stored value falls back to the role default.
 */
export function readCoreToolsOverride(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (isStringArray(value)) return value;
  console.warn(
    '[core-tools] runtimeConfig.coreTools must be an array of strings; using the role default',
  );
  return undefined;
}

/**
 * Resolve the always-on core tool ids for an agent.
 * runtimeConfig.coreTools replaces the role default when present.
 * Discovery ids stay in the core set so a wake can always list and inspect tools.
 */
export function resolveCoreToolIds(
  agent: CoreToolsAgentLike,
  options?: { chat?: boolean },
): string[] {
  const stored = readCoreToolsOverride(
    (agent.runtimeConfig as { coreTools?: unknown } | null | undefined)?.coreTools,
  );
  const base =
    stored !== undefined
      ? stored
      : [...(ROLE_DEFAULT_CORE_TOOL_IDS[agent.role] ?? SHARED_HEARTBEAT_CORE_TOOL_IDS)];
  const ids = [...base, 'listTools', 'getToolDetails'];
  if (options?.chat) ids.push(...CHAT_CORE_TOOL_IDS);
  return uniqueSorted(ids);
}
