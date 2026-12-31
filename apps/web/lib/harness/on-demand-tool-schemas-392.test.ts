/**
 * #392 — CI-run pins: a heartbeat step sends fewer tool schemas than the full
 * permitted set, and a non-core tool can be loaded for a later step.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RequestContext } from '@mastra/core/request-context';
import { assembleAgentTools } from '../../../../packages/mastra/src/agent-factory';
import {
  measureToolSchemas,
  prepareOnDemandTools,
} from '../../../../packages/mastra/src/tool-search';

process.env.DATABASE_URL ??= 'postgres://ci:ci@127.0.0.1:1/unused';

function engineerRecord() {
  return {
    id: 'agent-392-ci',
    companyId: 'company-392-ci',
    name: 'Engineer',
    urlKey: 'eng',
    role: 'engineer',
    assignedSkills: ['control-plane'],
    assignedToolsets: ['comments'],
    runtimeConfig: {},
    adapterType: 'lmstudio',
    adapterConfig: {},
    modelId: 'test-model',
    mcpServerIds: [],
  } as never;
}

function ceoRecord() {
  return {
    id: 'agent-392-ci-ceo',
    companyId: 'company-392-ci',
    name: 'CEO',
    urlKey: 'ceo',
    role: 'ceo',
    assignedSkills: ['control-plane'],
    assignedToolsets: ['comments', 'approvals', 'roster'],
    runtimeConfig: {},
    adapterType: 'lmstudio',
    adapterConfig: {},
    modelId: 'test-model',
    mcpServerIds: [],
  } as never;
}

async function runProcessors(
  processors: Array<{ processInputStep?: (args: never) => Promise<unknown> | unknown }>,
  tools: Record<string, unknown>,
  requestContext: RequestContext,
) {
  let currentTools = tools;
  const messageList = { addSystem() {} };
  for (const processor of processors) {
    if (!processor.processInputStep) continue;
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

describe('#392 on-demand heartbeat tool schemas', () => {
  it('core-only wakes send fewer schemas than the full permitted set', async () => {
    const record = engineerRecord();
    const tools = await assembleAgentTools(record);
    const prepared = prepareOnDemandTools(record, tools);
    const requestContext = new RequestContext();
    requestContext.set('mastra__threadId', 'thread-392-ci');
    const stepTools = await runProcessors(prepared.processors as never, prepared.agentTools, requestContext);

    const full = measureToolSchemas(tools);
    const step = measureToolSchemas(stepTools);
    assert.equal(full.count, 26, 'engineer with comments assembles 26 permitted schemas');
    assert.equal(step.count, 15, 'engineer step 0 sends 15 schemas (13 core + search/load)');
    assert.ok(step.bytes < full.bytes);
    assert.ok(
      !Object.values(stepTools).some((tool) => (tool as { id?: string }).id === 'addComment'),
      'addComment is permitted but not core, so step 0 must omit its schema',
    );
  });

  it('CEO step 0 sends the claimed core-plus-meta schema count', async () => {
    const record = ceoRecord();
    const tools = await assembleAgentTools(record);
    const prepared = prepareOnDemandTools(record, tools);
    const requestContext = new RequestContext();
    requestContext.set('mastra__threadId', 'thread-392-ci-ceo');
    const stepTools = await runProcessors(prepared.processors as never, prepared.agentTools, requestContext);

    const full = measureToolSchemas(tools);
    const step = measureToolSchemas(stepTools);
    assert.equal(full.count, 37, 'CEO with comments/approvals/roster assembles 37 permitted schemas');
    assert.equal(step.count, 21, 'CEO step 0 sends 21 schemas (19 core + search/load)');
    assert.ok(step.bytes < full.bytes);
  });

  it('unassigned tools are absent from the searchable catalog and cannot be loaded', async () => {
    const record = engineerRecord();
    const tools = await assembleAgentTools(record);
    const prepared = prepareOnDemandTools(record, tools);
    assert.ok(!('createGoalTool' in tools), 'engineer fixture must not assemble createGoal');
    assert.ok(
      !Object.values(prepared.agentTools).some((tool) => (tool as { id?: string }).id === 'createGoal'),
      'createGoal is not core',
    );

    const requestContext = new RequestContext();
    requestContext.set('mastra__threadId', 'thread-392-ci-deny');
    const systems: string[] = [];
    let currentTools = prepared.agentTools;
    for (const processor of prepared.processors as Array<{ processInputStep?: (args: never) => Promise<unknown> | unknown }>) {
      if (!processor.processInputStep) continue;
      const result = (await processor.processInputStep({
        tools: currentTools,
        messageList: { addSystem(text: string) { systems.push(text); } },
        messages: [],
        requestContext,
        stepNumber: 0,
      } as never)) as { tools?: Record<string, unknown> } | void;
      if (result && typeof result === 'object' && result.tools) currentTools = result.tools;
    }
    const catalog = systems.join('\n');
    assert.ok(catalog.includes('addComment'), 'permitted non-core tools stay in the injected catalog');
    assert.ok(!catalog.includes('createGoal'), 'unassigned createGoal must not appear in the injected catalog');
    assert.ok(!catalog.includes('createApproval'), 'unassigned createApproval must not appear in the injected catalog');

    const loadTool = currentTools.load_tool as {
      execute: (
        input: { toolName: string },
        ctx: { requestContext: RequestContext },
      ) => Promise<{ success: boolean }>;
    };
    const loaded = await loadTool.execute({ toolName: 'createGoal' }, { requestContext });
    assert.equal(loaded.success, false);

    const searchTool = currentTools.search_tools as {
      execute: (
        input: { query: string },
        ctx: { requestContext: RequestContext },
      ) => Promise<{ results: Array<{ name: string }> }>;
    };
    const searched = await searchTool.execute({ query: 'createGoal approval' }, { requestContext });
    assert.ok(!searched.results.some((result) => result.name === 'createGoal' || result.name === 'createApproval'));
  });

  it('ungranted browser, workspace, and unknown request tools are refused by source', async () => {
    const record = engineerRecord();
    const tools = await assembleAgentTools(record);
    const prepared = prepareOnDemandTools(record, tools, { controllerBuiltins: true });
    const requestContext = new RequestContext();
    requestContext.set('mastra__threadId', 'thread-392-ci-source-deny');
    const systems: string[] = [];
    let currentTools: Record<string, unknown> = {
      ...prepared.agentTools,
      browser_goto: { id: 'browser_goto', description: 'goto' },
      mastra_workspace_execute_command: { id: 'mastra_workspace_execute_command', description: 'exec' },
      read_file: { id: 'read_file', description: 'read' },
    };
    for (const processor of prepared.processors as Array<{ processInputStep?: (args: never) => Promise<unknown> | unknown }>) {
      if (!processor.processInputStep) continue;
      const result = (await processor.processInputStep({
        tools: currentTools,
        messageList: { addSystem(text: string) { systems.push(text); } },
        messages: [],
        requestContext,
        stepNumber: 0,
      } as never)) as { tools?: Record<string, unknown> } | void;
      if (result && typeof result === 'object' && result.tools) currentTools = result.tools;
    }
    const catalog = systems.join('\n');
    const ids = Object.values(currentTools).map((tool) => (tool as { id?: string }).id);
    for (const denied of ['browser_goto', 'mastra_workspace_execute_command', 'read_file']) {
      assert.ok(!ids.includes(denied), `${denied} must not be visible at step 0`);
      assert.ok(!catalog.includes(denied), `${denied} must not appear in the injected catalog`);
    }
    const loadTool = currentTools.load_tool as {
      execute: (
        input: { toolName: string },
        ctx: { requestContext: RequestContext },
      ) => Promise<{ success: boolean }>;
    };
    const searchTool = currentTools.search_tools as {
      execute: (
        input: { query: string },
        ctx: { requestContext: RequestContext },
      ) => Promise<{ results: Array<{ name: string }> }>;
    };
    for (const denied of ['browser_goto', 'mastra_workspace_execute_command', 'read_file']) {
      const loaded = await loadTool.execute({ toolName: denied }, { requestContext });
      assert.equal(loaded.success, false, `load_tool must refuse ${denied}`);
      const searched = await searchTool.execute({ query: denied }, { requestContext });
      assert.ok(
        !searched.results.some((result) => result.name === denied),
        `search_tools must not reveal ${denied}`,
      );
    }
  });

  it('a heartbeat can discover and use a non-core tool in the same wake', async () => {
    const record = engineerRecord();
    const tools = await assembleAgentTools(record);
    const prepared = prepareOnDemandTools(record, tools);
    const requestContext = new RequestContext();
    requestContext.set('mastra__threadId', 'thread-392-ci-load');

    const step0 = await runProcessors(prepared.processors as never, prepared.agentTools, requestContext);
    const loadTool = step0.load_tool as {
      execute: (
        input: { toolName: string },
        ctx: { requestContext: RequestContext },
      ) => Promise<{ success: boolean; toolName?: string }>;
    };
    const loaded = await loadTool.execute({ toolName: 'addComment' }, { requestContext });
    assert.equal(loaded.success, true);

    const step1 = await runProcessors(prepared.processors as never, prepared.agentTools, requestContext);
    const addComment = Object.values(step1).find((tool) => (tool as { id?: string }).id === 'addComment') as
      | { execute?: unknown }
      | undefined;
    assert.ok(addComment, 'addComment must be callable on the step after load_tool');
    assert.equal(typeof addComment.execute, 'function');
  });
});
