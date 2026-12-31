import { ToolSearchProcessor, type InputProcessorOrWorkflow, type Processor } from '@mastra/core/processors';
import type { Tool } from '@mastra/core/tools';
import type { Agent as AgentRecord } from '@tourbillon/db';
import { resolveCoreToolIds, type AgentRuntimeConfig } from '@tourbillon/shared';
import { serializeToolInputSchema } from './tools/tool-schema-serialize';

export const TOOL_SCHEMA_COUNT_KEY = 'toolSchemaCount';
export const TOOL_SCHEMA_BYTES_KEY = 'toolSchemaBytes';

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

/**
 * ToolSearchProcessor withholds request-resolved tools (including the always-on
 * core) when includeResolvedTools is set, which is what keeps workspace and
 * browser schemas off the default step. This processor puts the core tools back
 * in a stable order after search/load injection.
 */
export class RestoreCoreToolsProcessor implements Processor<'restore-core-tools'> {
  readonly id = 'restore-core-tools' as const;
  readonly name = 'Restore Core Tools';

  constructor(private readonly coreTools: Record<string, unknown>) {}

  async processInputStep(args: { tools?: Record<string, unknown> }): Promise<{ tools: Record<string, unknown> }> {
    const merged: Record<string, unknown> = { ...(args.tools ?? {}) };
    for (const [key, tool] of Object.entries(this.coreTools)) {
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

export function buildOnDemandToolProcessors(options: {
  coreTools: Record<string, unknown>;
  searchableTools: Record<string, unknown>;
}): InputProcessorOrWorkflow[] {
  const search = new ToolSearchProcessor({
    tools: options.searchableTools as Record<string, Tool>,
    includeResolvedTools: true,
    injectCatalog: Object.keys(options.searchableTools).length > 0,
    storage: 'context',
    search: { topK: 5, minScore: 0, autoLoad: false },
  });
  return [search, new RestoreCoreToolsProcessor(options.coreTools), new ToolSchemaStatsProcessor()];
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
  options?: { chat?: boolean; enabled?: boolean },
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
    processors: buildOnDemandToolProcessors({ coreTools: core, searchableTools: searchable }),
    coreIds,
    searchableCount: Object.keys(searchable).length,
  };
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
