import { ToolSearchProcessor, type InputProcessorOrWorkflow, type Processor } from '@mastra/core/processors';
import type { Tool } from '@mastra/core/tools';
import type { Agent as AgentRecord } from '@tourbillon/db';
import { resolveCoreToolIds, type AgentRuntimeConfig } from '@tourbillon/shared';
import { serializeToolInputSchema } from './tools/tool-schema-serialize';
import { REQUEST_WIDGET_SPECS_KEY } from './tools/widget-tools';

export const TOOL_SCHEMA_COUNT_KEY = 'toolSchemaCount';
export const TOOL_SCHEMA_BYTES_KEY = 'toolSchemaBytes';

/** Request-context key for tools that must stay callable at step 0. */
export const ALWAYS_VISIBLE_REQUEST_TOOLS_KEY = 'tourbillon.alwaysVisibleRequestTools';
/** Request-context key for every tool id Mastra resolved onto this step. */
export const RESOLVED_REQUEST_TOOL_IDS_KEY = 'tourbillon.resolvedRequestToolIds';

/**
 * Mastra AgentController built-in tool ids (`BuiltinToolId` in @mastra/core 1.81.0).
 * Heartbeat leaves a subset enabled; chat disables the task_* tools as well.
 */
export const MASTRA_CONTROLLER_BUILTIN_TOOL_IDS = [
  'ask_user',
  'submit_plan',
  'task_write',
  'task_update',
  'task_complete',
  'task_check',
  'subagent',
] as const;

/** Built-ins the heartbeat controller turns off. Remaining ids stay enabled. */
export const HEARTBEAT_CONTROLLER_DISABLED_BUILTIN_TOOLS = [
  'ask_user',
  'submit_plan',
  'subagent',
] as const;

/** Enabled heartbeat controller built-ins: Mastra's catalog minus the disabled set. */
export function heartbeatControllerAlwaysVisibleBuiltinIds(): string[] {
  const disabled = new Set<string>(HEARTBEAT_CONTROLLER_DISABLED_BUILTIN_TOOLS);
  return MASTRA_CONTROLLER_BUILTIN_TOOL_IDS.filter((id) => !disabled.has(id));
}

/**
 * AgentController built-ins that stay enabled on heartbeat controllers.
 * Derived from Mastra's catalog and the heartbeat disable list.
 * Chat disables these; widgets are request-scoped instead.
 */
export const CONTROLLER_BUILTIN_CORE_TOOL_IDS = heartbeatControllerAlwaysVisibleBuiltinIds();

const META_TOOL_IDS = new Set(['search_tools', 'load_tool']);
const CONTROLLER_BUILTIN_CORE_TOOL_ID_SET = new Set<string>(CONTROLLER_BUILTIN_CORE_TOOL_IDS);

export interface OnDemandToolAccess {
  /** Heartbeat AgentController leaves task_* built-ins enabled. Chat and durable agents do not. */
  controllerBuiltins: boolean;
  allowBrowser: boolean;
  allowWorkspace: boolean;
}

export interface ToolSchemaStats {
  count: number;
  bytes: number;
  ids: string[];
}

function toolIdOf(key: string, tool: unknown): string {
  if (tool && typeof tool === 'object' && 'id' in tool && typeof (tool as { id: unknown }).id === 'string') {
    return (tool as { id: string }).id;
  }
  return key.replace(/Tool$/, '');
}

function sortedEntries(tools: Record<string, unknown>): Array<[string, unknown]> {
  return Object.entries(tools).sort(([keyA, toolA], [keyB, toolB]) => {
    const idCmp = toolIdOf(keyA, toolA).localeCompare(toolIdOf(keyB, toolB));
    return idCmp !== 0 ? idCmp : keyA.localeCompare(keyB);
  });
}

/** Stable key order so the prompt prefix stays cacheable across steps. */
export function orderTools(tools: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(sortedEntries(tools));
}

export function splitToolsForSearch(
  tools: Record<string, unknown>,
  coreIds: readonly string[],
): { core: Record<string, unknown>; searchable: Record<string, unknown> } {
  const coreSet = new Set(coreIds);
  const core: Record<string, unknown> = {};
  const searchable: Record<string, unknown> = {};
  for (const [key, tool] of sortedEntries(tools)) {
    const id = toolIdOf(key, tool);
    if (coreSet.has(id) || coreSet.has(key)) core[key] = tool;
    else searchable[key] = tool;
  }
  return { core, searchable };
}

export function measureToolSchemas(tools: Record<string, unknown> | undefined): ToolSchemaStats {
  const ids: string[] = [];
  const schemas: unknown[] = [];
  for (const [key, tool] of sortedEntries(tools ?? {})) {
    ids.push(toolIdOf(key, tool));
    const schema =
      tool && typeof tool === 'object' && 'inputSchema' in tool
        ? serializeToolInputSchema((tool as { inputSchema: unknown }).inputSchema)
        : null;
    schemas.push({
      id: toolIdOf(key, tool),
      description:
        tool && typeof tool === 'object' && 'description' in tool && typeof tool.description === 'string'
          ? tool.description
          : '',
      inputSchema: schema,
    });
  }
  const serialized = JSON.stringify(schemas);
  return { count: ids.length, bytes: Buffer.byteLength(serialized, 'utf8'), ids };
}

export function isBrowserToolId(id: string): boolean {
  return id.startsWith('browser_');
}

export function isWorkspaceToolId(id: string): boolean {
  return id.startsWith('mastra_workspace_');
}

export function isOnDemandRequestToolId(id: string): boolean {
  return isWorkspaceToolId(id) || isBrowserToolId(id);
}

export function onDemandToolAccessFromAgent(
  agentRecord: Pick<AgentRecord, 'assignedToolsets'>,
  options?: { controllerBuiltins?: boolean },
): OnDemandToolAccess {
  const toolsets = agentRecord.assignedToolsets ?? [];
  return {
    controllerBuiltins: options?.controllerBuiltins === true,
    allowBrowser: toolsets.includes('browser'),
    allowWorkspace: toolsets.includes('code-execution'),
  };
}

function requestWidgetToolIds(requestContext?: { get?: (key: string) => unknown }): Set<string> {
  const specs = requestContext?.get?.(REQUEST_WIDGET_SPECS_KEY);
  if (!Array.isArray(specs)) return new Set();
  const ids = new Set<string>();
  for (const spec of specs) {
    if (spec && typeof spec === 'object' && 'name' in spec && typeof spec.name === 'string' && spec.name.length > 0) {
      ids.add(spec.name);
    }
  }
  return ids;
}

function grantedOnDemandRequestTool(id: string, access: OnDemandToolAccess): boolean {
  if (isBrowserToolId(id)) return access.allowBrowser;
  if (isWorkspaceToolId(id)) return access.allowWorkspace;
  return false;
}

function permittedIdSet(
  coreTools: Record<string, unknown>,
  searchableTools: Record<string, unknown>,
): Set<string> {
  const ids = new Set<string>();
  for (const [key, tool] of Object.entries(coreTools)) {
    ids.add(key);
    ids.add(toolIdOf(key, tool));
  }
  for (const [key, tool] of Object.entries(searchableTools)) {
    ids.add(key);
    ids.add(toolIdOf(key, tool));
  }
  return ids;
}

function isAlwaysVisibleRequestTool(
  key: string,
  tool: unknown,
  access: OnDemandToolAccess,
  widgetIds: Set<string>,
): boolean {
  const id = toolIdOf(key, tool);
  if (META_TOOL_IDS.has(id) || META_TOOL_IDS.has(key)) return false;
  if (access.controllerBuiltins && (CONTROLLER_BUILTIN_CORE_TOOL_ID_SET.has(id) || CONTROLLER_BUILTIN_CORE_TOOL_ID_SET.has(key))) {
    return true;
  }
  return widgetIds.has(id) || widgetIds.has(key);
}

function readRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

function readIdSet(value: unknown): Set<string> {
  if (value instanceof Set) {
    return new Set([...value].filter((id): id is string => typeof id === 'string'));
  }
  if (Array.isArray(value)) {
    return new Set(value.filter((id): id is string => typeof id === 'string'));
  }
  return new Set();
}

/**
 * Capture request-resolved tools before ToolSearchProcessor withholds them.
 * Widget tools and heartbeat controller task_* tools were directly callable
 * before on-demand schemas; they stay part of the always-on set.
 */
export class SnapshotAlwaysVisibleRequestToolsProcessor
  implements Processor<'snapshot-always-visible-request-tools'>
{
  readonly id = 'snapshot-always-visible-request-tools' as const;
  readonly name = 'Snapshot Always-Visible Request Tools';

  constructor(private readonly access: OnDemandToolAccess) {}

  async processInputStep(args: {
    tools?: Record<string, unknown>;
    requestContext?: {
      get?: (key: string) => unknown;
      set?: (key: string, value: unknown) => void;
    };
  }): Promise<void> {
    const alwaysVisible: Record<string, unknown> = {};
    const resolvedIds = new Set<string>();
    const widgetIds = requestWidgetToolIds(args.requestContext);
    for (const [key, tool] of Object.entries(args.tools ?? {})) {
      const id = toolIdOf(key, tool);
      resolvedIds.add(id);
      resolvedIds.add(key);
      if (isAlwaysVisibleRequestTool(key, tool, this.access, widgetIds)) {
        alwaysVisible[key] = tool;
      }
    }
    args.requestContext?.set?.(ALWAYS_VISIBLE_REQUEST_TOOLS_KEY, alwaysVisible);
    args.requestContext?.set?.(RESOLVED_REQUEST_TOOL_IDS_KEY, resolvedIds);
  }
}

/**
 * ToolSearchProcessor withholds request-resolved tools (including the always-on
 * core) when includeResolvedTools is set, which is what keeps workspace and
 * browser schemas off the default step. This processor puts the core tools and
 * the snapshotted request-scoped / controller built-in tools back in a stable
 * order after search/load injection.
 */
export class RestoreCoreToolsProcessor implements Processor<'restore-core-tools'> {
  readonly id = 'restore-core-tools' as const;
  readonly name = 'Restore Core Tools';

  constructor(
    private readonly coreTools: Record<string, unknown>,
    private readonly permittedIds: Set<string> = new Set(),
    private readonly access: OnDemandToolAccess = {
      controllerBuiltins: false,
      allowBrowser: false,
      allowWorkspace: false,
    },
  ) {}

  async processInputStep(args: {
    tools?: Record<string, unknown>;
    requestContext?: { get?: (key: string) => unknown };
  }): Promise<{ tools: Record<string, unknown> }> {
    const alwaysVisible = readRecord(args.requestContext?.get?.(ALWAYS_VISIBLE_REQUEST_TOOLS_KEY));
    const merged: Record<string, unknown> = {};
    for (const [key, tool] of Object.entries(args.tools ?? {})) {
      if (
        isSearchableToolAllowed({
          toolName: key,
          tool,
          permittedIds: this.permittedIds,
          access: this.access,
          requestContext: args.requestContext,
        }) ||
        META_TOOL_IDS.has(toolIdOf(key, tool)) ||
        META_TOOL_IDS.has(key)
      ) {
        merged[key] = tool;
      }
    }
    for (const [key, tool] of Object.entries(this.coreTools)) {
      merged[key] = tool;
    }
    for (const [key, tool] of Object.entries(alwaysVisible)) {
      merged[key] = tool;
    }
    return { tools: orderTools(merged) };
  }
}

/** Record the tool schemas the model is about to see, for observability. */
export class ToolSchemaStatsProcessor implements Processor<'tool-schema-stats'> {
  readonly id = 'tool-schema-stats' as const;
  readonly name = 'Tool Schema Stats';

  async processInputStep(args: {
    tools?: Record<string, unknown>;
    requestContext?: { set?: (key: string, value: unknown) => void };
  }): Promise<void> {
    const stats = measureToolSchemas(args.tools);
    args.requestContext?.set?.(TOOL_SCHEMA_COUNT_KEY, stats.count);
    args.requestContext?.set?.(TOOL_SCHEMA_BYTES_KEY, stats.bytes);
  }
}

function isSearchableToolAllowed(options: {
  toolName: string;
  tool: unknown;
  permittedIds: Set<string>;
  access: OnDemandToolAccess;
  requestContext?: { get?: (key: string) => unknown };
}): boolean {
  const id = toolIdOf(options.toolName, options.tool);
  if (options.permittedIds.has(id) || options.permittedIds.has(options.toolName)) return true;

  const alwaysVisible = readRecord(options.requestContext?.get?.(ALWAYS_VISIBLE_REQUEST_TOOLS_KEY));
  if (id in alwaysVisible || options.toolName in alwaysVisible) return true;
  for (const [key, tool] of Object.entries(alwaysVisible)) {
    if (toolIdOf(key, tool) === id) return true;
  }

  if (grantedOnDemandRequestTool(id, options.access) || grantedOnDemandRequestTool(options.toolName, options.access)) {
    const resolved = readIdSet(options.requestContext?.get?.(RESOLVED_REQUEST_TOOL_IDS_KEY));
    return resolved.has(id) || resolved.has(options.toolName);
  }
  return false;
}

export function buildOnDemandToolProcessors(options: {
  coreTools: Record<string, unknown>;
  searchableTools: Record<string, unknown>;
  access: OnDemandToolAccess;
}): InputProcessorOrWorkflow[] {
  const permittedIds = permittedIdSet(options.coreTools, options.searchableTools);
  const search = new ToolSearchProcessor({
    tools: options.searchableTools as Record<string, Tool>,
    includeResolvedTools: true,
    injectCatalog: Object.keys(options.searchableTools).length > 0,
    storage: 'context',
    search: { topK: 5, minScore: 0, autoLoad: false },
    filter: ({ toolName, tool, requestContext }) =>
      isSearchableToolAllowed({
        toolName,
        tool,
        permittedIds,
        access: options.access,
        requestContext,
      }),
  });
  return [
    new SnapshotAlwaysVisibleRequestToolsProcessor(options.access),
    search,
    new RestoreCoreToolsProcessor(options.coreTools, permittedIds, options.access),
    new ToolSchemaStatsProcessor(),
  ];
}

export function resolveAgentCoreToolIds(
  agentRecord: AgentRecord,
  options?: { chat?: boolean },
): string[] {
  return resolveCoreToolIds(
    {
      role: agentRecord.role,
      runtimeConfig: agentRecord.runtimeConfig as AgentRuntimeConfig | null | undefined,
    },
    options,
  );
}

export function prepareOnDemandTools(
  agentRecord: AgentRecord,
  tools: Record<string, unknown>,
  options?: { chat?: boolean; enabled?: boolean; controllerBuiltins?: boolean },
): {
  agentTools: Record<string, unknown>;
  processors: InputProcessorOrWorkflow[];
  coreIds: string[];
  searchableCount: number;
} {
  if (options?.enabled === false) {
    return {
      agentTools: orderTools(tools),
      processors: [new ToolSchemaStatsProcessor()],
      coreIds: Object.keys(tools),
      searchableCount: 0,
    };
  }
  const coreIds = resolveAgentCoreToolIds(agentRecord, { chat: options?.chat });
  const { core, searchable } = splitToolsForSearch(tools, coreIds);
  return {
    agentTools: core,
    processors: buildOnDemandToolProcessors({
      coreTools: core,
      searchableTools: searchable,
      access: onDemandToolAccessFromAgent(agentRecord, {
        controllerBuiltins: options?.chat ? false : options?.controllerBuiltins === true,
      }),
    }),
    coreIds,
    searchableCount: Object.keys(searchable).length,
  };
}

/** Core tools plus the two meta-tools the wake-runner budget snapshot counts. */
export function heartbeatStepZeroBudgetTools(
  agentRecord: AgentRecord,
  tools: Record<string, unknown>,
): unknown[] {
  return budgetSnapshotTools(prepareOnDemandTools(agentRecord, tools).agentTools);
}

/**
 * Placeholder schemas for the two meta-tools ToolSearchProcessor injects at
 * step time. The wake-runner budget snapshot can count them before the run.
 */
export const ON_DEMAND_META_TOOL_SCHEMAS = [
  {
    id: 'search_tools',
    name: 'search_tools',
    description: 'Search permitted tools by keyword.',
    inputSchema: {
      type: 'object',
      properties: { query: { type: 'string' } },
      required: ['query'],
    },
  },
  {
    id: 'load_tool',
    name: 'load_tool',
    description: 'Load one or more permitted tools for later steps.',
    inputSchema: {
      type: 'object',
      properties: {
        toolName: { type: 'string' },
        toolNames: { type: 'array', items: { type: 'string' } },
      },
    },
  },
] as const;

/** Core tools plus the two meta-tools the first model step actually sends. */
export function budgetSnapshotTools(agentTools: Record<string, unknown>): unknown[] {
  return [...Object.values(agentTools), ...ON_DEMAND_META_TOOL_SCHEMAS];
}

export const ON_DEMAND_TOOLS_PROMPT = [
  '## Tools (on demand)',
  '',
  'A small core set of tools is already available on every step.',
  'Other permitted tools are listed by name in the catalog.',
  'Call `load_tool` with a tool id, or a list of ids, to activate one or more of them before first use.',
  'Use `search_tools` when you need to find a tool by keyword.',
  '`listTools` and `getToolDetails` still return the permitted catalog and a single schema.',
  'A tool that is not loaded yet cannot be called until the next step after `load_tool`.',
].join('\n');
