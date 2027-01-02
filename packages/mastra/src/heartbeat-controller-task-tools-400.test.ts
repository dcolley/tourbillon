/**
 * #400 — heartbeat controller task tools stay visible at step 0.
 * Builds the backing Agent through the real buildControllerModes path.
 * Service-free via the same assembly deps seam as the #392 wiring pin.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { Memory } from '@mastra/memory';
import { z } from 'zod';
import type { Agent as AgentRecord, LlmProvider } from '@tourbillon/db';
import { buildControllerModes } from './controller-config';
import {
  CONTROLLER_BUILTIN_CORE_TOOL_IDS,
  HEARTBEAT_CONTROLLER_DISABLED_BUILTIN_TOOLS,
  MASTRA_CONTROLLER_BUILTIN_TOOL_IDS,
  heartbeatControllerAlwaysVisibleBuiltinIds,
} from './tool-search';

process.env.DATABASE_URL ??= 'postgres://ci:ci@127.0.0.1:1/unused';

const TASK_TOOL_IDS = ['task_write', 'task_update', 'task_complete', 'task_check'] as const;

const providerRow = {
  id: 'prov-400-heartbeat',
  name: 'Heartbeat Provider',
  type: 'openai',
  baseURL: 'http://127.0.0.1:1234/v1',
  apiKey: ['test', 'key'].join('-'),
  headers: {},
  apiMode: 'chat',
  defaultModelSettings: {},
  defaultModel: null,
  isDefault: false,
  stickiness: 'off',
  stickinessHeaderName: 'x-litellm-session-id',
  createdAt: new Date(),
  updatedAt: new Date(),
} as unknown as LlmProvider;

function stubDeps() {
  const memory = new Memory({
    storage: { id: 'heartbeat-400-mem', getStore: async () => undefined } as never,
    options: { lastMessages: 20 },
  });
  return {
    getMemory: async () => memory,
    resolveProviderRow: async () => ({ row: providerRow, fallbackFrom: null }),
  };
}

function engineerRecord(): AgentRecord {
  return {
    id: 'agent-400-heartbeat',
    companyId: 'company-400-heartbeat',
    name: 'Engineer',
    urlKey: 'eng-400-heartbeat',
    role: 'engineer',
    instructionsBundleSoulMd: '',
    instructionsBundleAgentsMd: '',
    assignedSkills: ['control-plane'],
    assignedToolsets: ['comments'],
    runtimeConfig: {},
    adapterType: 'lmstudio',
    adapterConfig: {},
    modelId: 'test-model',
    providerId: providerRow.id,
    active: true,
    mcpServerIds: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as AgentRecord;
}

function fakeTool(id: string) {
  return createTool({
    id,
    description: `${id} description`,
    inputSchema: z.object({ value: z.string().optional() }),
    execute: async () => ({ ok: true, id }),
  });
}

function toolIds(tools: Record<string, unknown>): string[] {
  return Object.values(tools).map((tool) => (tool as { id?: string }).id ?? '');
}

async function runOnDemandProcessors(
  processors: Array<{ id?: string; processInputStep?: (args: never) => Promise<unknown> | unknown }>,
  tools: Record<string, unknown>,
  requestContext: RequestContext,
) {
  let currentTools = tools;
  const messageList = { addSystem() {} };
  for (const processor of processors) {
    if (!processor.processInputStep) continue;
    if (
      processor.id !== 'snapshot-always-visible-request-tools' &&
      processor.id !== 'tool-search' &&
      processor.id !== 'restore-core-tools' &&
      processor.id !== 'tool-schema-stats'
    ) {
      continue;
    }
    const result = (await processor.processInputStep({
      tools: currentTools,
      messageList,
      messages: [],
      requestContext,
      stepNumber: 0,
    } as never)) as { tools?: Record<string, unknown> } | void;
    if (result && typeof result === 'object' && result.tools) {
      currentTools = result.tools;
    }
  }
  return currentTools;
}

describe('#400 heartbeat controller task tools at step 0', () => {
  it('derives the always-visible set from Mastra built-ins minus the heartbeat disable list', () => {
    assert.deepEqual(
      [...MASTRA_CONTROLLER_BUILTIN_TOOL_IDS],
      ['ask_user', 'submit_plan', 'task_write', 'task_update', 'task_complete', 'task_check', 'subagent'],
    );
    assert.deepEqual([...HEARTBEAT_CONTROLLER_DISABLED_BUILTIN_TOOLS], ['ask_user', 'submit_plan', 'subagent']);
    assert.deepEqual(heartbeatControllerAlwaysVisibleBuiltinIds(), [...TASK_TOOL_IDS]);
    assert.deepEqual([...CONTROLLER_BUILTIN_CORE_TOOL_IDS], [...TASK_TOOL_IDS]);
  });

  it('buildControllerModes keeps task_write/task_update/task_complete/task_check visible at step 0', async () => {
    const record = engineerRecord();
    const { agent } = await buildControllerModes(record, undefined, stubDeps());
    const registered = await agent.listTools();
    const processors = await (
      agent as unknown as {
        listConfiguredInputProcessors: () => Promise<
          Array<{ id?: string; processInputStep?: (args: never) => Promise<unknown> | unknown }>
        >;
      }
    ).listConfiguredInputProcessors();

    const requestContext = new RequestContext();
    requestContext.set('mastra__threadId', 'thread-400-heartbeat-task');
    const requestTools: Record<string, unknown> = { ...registered };
    for (const id of TASK_TOOL_IDS) {
      requestTools[id] = fakeTool(id);
    }

    const stepTools = await runOnDemandProcessors(processors, requestTools, requestContext);
    const visible = toolIds(stepTools);
    for (const id of TASK_TOOL_IDS) {
      const tool = Object.values(stepTools).find((entry) => (entry as { id?: string }).id === id) as
        | { execute?: unknown }
        | undefined;
      assert.ok(visible.includes(id), `${id} must stay visible at step 0 on the heartbeat controller path`);
      assert.ok(tool, `${id} must stay callable at step 0`);
      assert.equal(typeof tool.execute, 'function');
    }
  });
});
