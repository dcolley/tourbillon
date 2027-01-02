/**
 * #392 — heartbeat/chat tool schemas are sent on demand.
 * Service-free: fake tools plus the real ToolSearchProcessor chain.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { RequestContext } from '@mastra/core/request-context';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';
import {
  RestoreCoreToolsProcessor,
  TOOL_SCHEMA_BYTES_KEY,
  TOOL_SCHEMA_COUNT_KEY,
  ToolSchemaStatsProcessor,
  heartbeatStepZeroBudgetTools,
  measureToolSchemas,
  orderTools,
  prepareOnDemandTools,
  splitToolsForSearch,
} from './tool-search';
import { REQUEST_WIDGET_SPECS_KEY } from './tools/widget-tools';
import { assembleAgentTools } from './agent-factory';

process.env.DATABASE_URL ??= 'postgres://ci:ci@127.0.0.1:1/unused';

function fakeTool(id: string, execute?: (input: unknown) => Promise<unknown> | unknown) {
  return createTool({
    id,
    description: `${id} description`,
    inputSchema: z.object({ value: z.string().optional() }),
    execute: async (input) => (execute ? execute(input) : { ok: true, id }),
  });
}

function agentRecord(role = 'engineer', assignedToolsets: string[] = []) {
  return {
    id: 'agent-392',
    companyId: 'company-392',
    name: 'Engineer',
    urlKey: 'eng',
    role,
    assignedToolsets,
    runtimeConfig: {},
    mcpServerIds: [],
  } as never;
}

function toolIds(tools: Record<string, unknown>): string[] {
  return Object.values(tools).map((tool) => (tool as { id?: string }).id ?? '');
}

async function probeRequestTools(
  prepared: ReturnType<typeof prepareOnDemandTools>,
  requestTools: Record<string, unknown>,
  requestContext: RequestContext,
) {
  const systems: string[] = [];
  let currentTools = requestTools;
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
  return { stepTools: currentTools, catalog: systems.join('\n') };
}

async function assertDeniedEverywhere(
  stepTools: Record<string, unknown>,
  catalog: string,
  requestContext: RequestContext,
  deniedId: string,
) {
  assert.ok(!toolIds(stepTools).includes(deniedId), `${deniedId} must not be visible at step 0`);
  assert.ok(!catalog.includes(deniedId), `${deniedId} must not appear in the injected catalog`);
  const loadTool = stepTools.load_tool as {
    execute: (
      input: { toolName: string },
      ctx: { requestContext: RequestContext },
    ) => Promise<{ success: boolean }>;
  };
  const loaded = await loadTool.execute({ toolName: deniedId }, { requestContext });
  assert.equal(loaded.success, false, `load_tool must refuse ${deniedId}`);
  const searchTool = stepTools.search_tools as {
    execute: (
      input: { query: string },
      ctx: { requestContext: RequestContext },
    ) => Promise<{ results: Array<{ name: string }> }>;
  };
  const searched = await searchTool.execute({ query: deniedId }, { requestContext });
  assert.ok(
    !searched.results.some((result) => result.name === deniedId),
    `search_tools must not reveal ${deniedId}`,
  );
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

describe('#392 on-demand tool schemas', () => {
  it('keeps tool order deterministic', () => {
    const ordered = orderTools({
      updateIssueTool: fakeTool('updateIssue'),
      getInboxTool: fakeTool('getInbox'),
    });
    assert.deepEqual(Object.keys(ordered), ['getInboxTool', 'updateIssueTool']);
  });

  it('splits core tools from the searchable remainder', () => {
    const tools = {
      getInboxTool: fakeTool('getInbox'),
      createIssueTool: fakeTool('createIssue'),
      listToolsTool: fakeTool('listTools'),
    };
    const { core, searchable } = splitToolsForSearch(tools, ['getInbox', 'listTools']);
    assert.deepEqual(Object.keys(core).sort(), ['getInboxTool', 'listToolsTool']);
    assert.deepEqual(Object.keys(searchable), ['createIssueTool']);
  });

  it('core-only wakes send fewer schemas than the full permitted set', async () => {
    const tools = {
      getInboxTool: fakeTool('getInbox'),
      updateIssueTool: fakeTool('updateIssue'),
      listToolsTool: fakeTool('listTools'),
      getToolDetailsTool: fakeTool('getToolDetails'),
      createIssueTool: fakeTool('createIssue'),
      addCommentTool: fakeTool('addComment'),
      createGoalTool: fakeTool('createGoal'),
    };
    const prepared = prepareOnDemandTools(agentRecord(), tools);
    const requestContext = new RequestContext();
    requestContext.set('mastra__threadId', 'thread-392');
    const stepTools = await runProcessors(prepared.processors as never, prepared.agentTools, requestContext);

    const full = measureToolSchemas(tools);
    const step = measureToolSchemas(stepTools);
    assert.ok(step.count < full.count, `step schemas ${step.count} must be fewer than full ${full.count}`);
    // Fake tools have tiny schemas; search/load meta-tools can outweigh them in bytes.
    // The assembled-engineer harness pin covers the real byte reduction.
    assert.ok(!('createIssueTool' in stepTools) && !Object.values(stepTools).some((t) => (t as { id?: string }).id === 'createIssue'));
    assert.ok(Object.values(stepTools).some((t) => (t as { id?: string }).id === 'getInbox'));
    assert.ok('search_tools' in stepTools);
    assert.ok('load_tool' in stepTools);
  });

  it('a wake can discover, load, and call a non-core tool', async () => {
    let used = false;
    const tools = {
      getInboxTool: fakeTool('getInbox'),
      listToolsTool: fakeTool('listTools'),
      getToolDetailsTool: fakeTool('getToolDetails'),
      createIssueTool: fakeTool('createIssue', () => {
        used = true;
        return { created: true };
      }),
    };
    const prepared = prepareOnDemandTools(agentRecord(), tools);
    const requestContext = new RequestContext();
    requestContext.set('mastra__threadId', 'thread-392-load');

    const step0 = await runProcessors(prepared.processors as never, prepared.agentTools, requestContext);
    const loadTool = step0.load_tool as {
      execute: (input: { toolName: string }, ctx: { requestContext: RequestContext }) => Promise<{ success: boolean }>;
    };
    const loaded = await loadTool.execute({ toolName: 'createIssue' }, { requestContext });
    assert.equal(loaded.success, true);

    const step1 = await runProcessors(prepared.processors as never, prepared.agentTools, requestContext);
    const createIssue = Object.values(step1).find((t) => (t as { id?: string }).id === 'createIssue') as {
      execute: (input: unknown, ctx: { requestContext: RequestContext }) => Promise<{ created: boolean }>;
    };
    assert.ok(createIssue, 'createIssue must be available after load_tool');
    const result = await createIssue.execute({ value: 'x' }, { requestContext });
    assert.equal(result.created, true);
    assert.equal(used, true);
  });

  it('records per-step schema count and size on the request context', async () => {
    const requestContext = new RequestContext();
    const stats = new ToolSchemaStatsProcessor();
    await stats.processInputStep({
      tools: { getInboxTool: fakeTool('getInbox') },
      requestContext,
    });
    assert.equal(requestContext.get(TOOL_SCHEMA_COUNT_KEY), 1);
    assert.equal(typeof requestContext.get(TOOL_SCHEMA_BYTES_KEY), 'number');
    assert.ok((requestContext.get(TOOL_SCHEMA_BYTES_KEY) as number) > 0);
  });

  it('restores core tools after search withholds request-resolved tools', async () => {
    const core = { getInboxTool: fakeTool('getInbox') };
    const restore = new RestoreCoreToolsProcessor(core);
    const result = await restore.processInputStep({
      tools: { search_tools: fakeTool('search_tools') },
    });
    assert.ok(result.tools.getInboxTool);
    assert.ok(result.tools.search_tools);
  });

  it('keeps chat widget tools callable at step 0', async () => {
    let called = false;
    const tools = {
      getInboxTool: fakeTool('getInbox'),
      listToolsTool: fakeTool('listTools'),
      getToolDetailsTool: fakeTool('getToolDetails'),
      addCommentTool: fakeTool('addComment'),
    };
    const prepared = prepareOnDemandTools(agentRecord(), tools, { chat: true });
    const requestContext = new RequestContext();
    requestContext.set('mastra__threadId', 'thread-392-chat-widget');
    requestContext.set(REQUEST_WIDGET_SPECS_KEY, [
      { name: 'pickOne', version: 1, description: 'pick one', propsSchema: z.object({}) },
    ]);
    const stepTools = await runProcessors(
      prepared.processors as never,
      {
        ...prepared.agentTools,
        pickOne: fakeTool('pickOne', () => {
          called = true;
          return { picked: true };
        }),
        mastra_workspace_execute_command: fakeTool('mastra_workspace_execute_command'),
      },
      requestContext,
    );
    const widget = Object.values(stepTools).find((tool) => (tool as { id?: string }).id === 'pickOne') as
      | { execute: (input: unknown, ctx: { requestContext: RequestContext }) => Promise<{ picked: boolean }> }
      | undefined;
    assert.ok(widget, 'chat widget tools must stay callable at step 0');
    assert.equal(typeof widget.execute, 'function');
    const result = await widget.execute({ value: 'a' }, { requestContext });
    assert.equal(result.picked, true);
    assert.equal(called, true);
    assert.ok(
      !Object.values(stepTools).some((tool) => (tool as { id?: string }).id === 'mastra_workspace_execute_command'),
      'workspace tools stay on demand',
    );
  });

  it('keeps heartbeat controller task tools callable at step 0', async () => {
    const tools = {
      getInboxTool: fakeTool('getInbox'),
      listToolsTool: fakeTool('listTools'),
      getToolDetailsTool: fakeTool('getToolDetails'),
      addCommentTool: fakeTool('addComment'),
    };
    const prepared = prepareOnDemandTools(agentRecord(), tools, { controllerBuiltins: true });
    const requestContext = new RequestContext();
    requestContext.set('mastra__threadId', 'thread-392-heartbeat-task');
    const requestTools = {
      ...prepared.agentTools,
      task_write: fakeTool('task_write'),
      task_update: fakeTool('task_update'),
      task_complete: fakeTool('task_complete'),
      task_check: fakeTool('task_check'),
      browser_goto: fakeTool('browser_goto'),
    };
    const stepTools = await runProcessors(prepared.processors as never, requestTools, requestContext);
    for (const id of ['task_write', 'task_update', 'task_complete', 'task_check']) {
      const tool = Object.values(stepTools).find((entry) => (entry as { id?: string }).id === id) as
        | { execute?: unknown }
        | undefined;
      assert.ok(tool, `${id} must stay callable at step 0`);
      assert.equal(typeof tool.execute, 'function');
    }
    assert.ok(
      !Object.values(stepTools).some((tool) => (tool as { id?: string }).id === 'browser_goto'),
      'browser tools stay on demand',
    );
  });

  it('load_tool and search_tools cannot reveal a tool the agent is not permitted to use', async () => {
    const tools = {
      getInboxTool: fakeTool('getInbox'),
      listToolsTool: fakeTool('listTools'),
      getToolDetailsTool: fakeTool('getToolDetails'),
      addCommentTool: fakeTool('addComment'),
    };
    const prepared = prepareOnDemandTools(agentRecord(), tools);
    const requestContext = new RequestContext();
    requestContext.set('mastra__threadId', 'thread-392-deny');
    const systems: string[] = [];
    let currentTools: Record<string, unknown> = {
      ...prepared.agentTools,
      createGoal: fakeTool('createGoal'),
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
    assert.ok(catalog.includes('addComment'), 'permitted non-core tools stay in the injected catalog');
    assert.ok(!catalog.includes('createGoal'), 'unassigned tools must not appear in the injected catalog');
    assert.ok(
      !Object.values(currentTools).some((tool) => (tool as { id?: string }).id === 'createGoal'),
      'an unpermitted request tool must not stay callable at step 0',
    );

    const loadTool = currentTools.load_tool as {
      execute: (
        input: { toolName: string },
        ctx: { requestContext: RequestContext },
      ) => Promise<{ success: boolean; message?: string }>;
    };
    const loaded = await loadTool.execute({ toolName: 'createGoal' }, { requestContext });
    assert.equal(loaded.success, false, 'load_tool must refuse an unpermitted tool');

    const searchTool = currentTools.search_tools as {
      execute: (
        input: { query: string },
        ctx: { requestContext: RequestContext },
      ) => Promise<{ results: Array<{ name: string }> }>;
    };
    const searched = await searchTool.execute({ query: 'createGoal' }, { requestContext });
    assert.ok(
      !searched.results.some((result) => result.name === 'createGoal'),
      'search_tools must not reveal an unpermitted tool',
    );

    const step1 = await runProcessors(prepared.processors as never, prepared.agentTools, requestContext);
    assert.ok(
      !Object.values(step1).some((tool) => (tool as { id?: string }).id === 'createGoal'),
      'an unpermitted tool must not become callable after a refused load',
    );
  });

  it('keeps tool order deterministic after load_tool', async () => {
    const tools = {
      updateIssueTool: fakeTool('updateIssue'),
      getInboxTool: fakeTool('getInbox'),
      listToolsTool: fakeTool('listTools'),
      getToolDetailsTool: fakeTool('getToolDetails'),
      createIssueTool: fakeTool('createIssue'),
      addCommentTool: fakeTool('addComment'),
    };
    const prepared = prepareOnDemandTools(agentRecord(), tools);
    const requestContext = new RequestContext();
    requestContext.set('mastra__threadId', 'thread-392-order');
    const step0 = await runProcessors(prepared.processors as never, prepared.agentTools, requestContext);
    const loadTool = step0.load_tool as {
      execute: (input: { toolName: string }, ctx: { requestContext: RequestContext }) => Promise<{ success: boolean }>;
    };
    const loaded = await loadTool.execute({ toolName: 'createIssue' }, { requestContext });
    assert.equal(loaded.success, true);

    const step1 = await runProcessors(prepared.processors as never, prepared.agentTools, requestContext);
    const ids = Object.values(step1).map((tool, index) => {
      const id = (tool as { id?: string }).id;
      return id ?? Object.keys(step1)[index];
    });
    const sorted = [...ids].sort((a, b) => a.localeCompare(b));
    assert.deepEqual(ids, sorted, 'step tools must stay sorted by id after load_tool');
    const again = await runProcessors(prepared.processors as never, prepared.agentTools, requestContext);
    assert.deepEqual(Object.keys(again), Object.keys(step1));
  });

  it('refuses ungranted browser, workspace, and unknown request tools by source', async () => {
    const tools = {
      getInboxTool: fakeTool('getInbox'),
      listToolsTool: fakeTool('listTools'),
      getToolDetailsTool: fakeTool('getToolDetails'),
      addCommentTool: fakeTool('addComment'),
    };
    const prepared = prepareOnDemandTools(agentRecord('engineer', []), tools, { controllerBuiltins: true });
    const requestContext = new RequestContext();
    requestContext.set('mastra__threadId', 'thread-392-source-deny');
    const { stepTools, catalog } = await probeRequestTools(
      prepared,
      {
        ...prepared.agentTools,
        browser_goto: fakeTool('browser_goto'),
        mastra_workspace_execute_command: fakeTool('mastra_workspace_execute_command'),
        read_file: fakeTool('read_file'),
        pickOne: fakeTool('pickOne'),
      },
      requestContext,
    );
    await assertDeniedEverywhere(stepTools, catalog, requestContext, 'browser_goto');
    await assertDeniedEverywhere(stepTools, catalog, requestContext, 'mastra_workspace_execute_command');
    await assertDeniedEverywhere(stepTools, catalog, requestContext, 'read_file');
    await assertDeniedEverywhere(stepTools, catalog, requestContext, 'pickOne');
  });

  it('granted browser and workspace request tools stay on demand and loadable', async () => {
    const tools = {
      getInboxTool: fakeTool('getInbox'),
      listToolsTool: fakeTool('listTools'),
      getToolDetailsTool: fakeTool('getToolDetails'),
      addCommentTool: fakeTool('addComment'),
    };
    const prepared = prepareOnDemandTools(
      agentRecord('engineer', ['browser', 'code-execution']),
      tools,
      { controllerBuiltins: true },
    );
    const requestContext = new RequestContext();
    requestContext.set('mastra__threadId', 'thread-392-source-allow');
    const { stepTools, catalog } = await probeRequestTools(
      prepared,
      {
        ...prepared.agentTools,
        browser_goto: fakeTool('browser_goto'),
        mastra_workspace_execute_command: fakeTool('mastra_workspace_execute_command'),
      },
      requestContext,
    );
    for (const id of ['browser_goto', 'mastra_workspace_execute_command']) {
      assert.ok(!toolIds(stepTools).includes(id), `${id} stays off step 0 until loaded`);
      assert.ok(catalog.includes(id), `${id} must appear in the catalog when the agent is granted that access`);
      const searchTool = stepTools.search_tools as {
        execute: (
          input: { query: string },
          ctx: { requestContext: RequestContext },
        ) => Promise<{ results: Array<{ name: string }> }>;
      };
      const searched = await searchTool.execute({ query: id }, { requestContext });
      assert.ok(
        searched.results.some((result) => result.name === id),
        `search_tools must find granted ${id}`,
      );
      const loadTool = stepTools.load_tool as {
        execute: (
          input: { toolName: string },
          ctx: { requestContext: RequestContext },
        ) => Promise<{ success: boolean }>;
      };
      const loaded = await loadTool.execute({ toolName: id }, { requestContext });
      assert.equal(loaded.success, true, `load_tool must allow granted ${id}`);
    }
  });

  it('counts core plus search_tools and load_tool in the wake-runner budget snapshot', async () => {
    const record = agentRecord('engineer', ['comments']);
    const tools = await assembleAgentTools(record);
    const prepared = prepareOnDemandTools(record, tools);
    const snapshot = heartbeatStepZeroBudgetTools(record, tools);
    const ids = snapshot.map((tool) => (tool as { id?: string }).id);
    assert.equal(snapshot.length, Object.keys(prepared.agentTools).length + 2);
    assert.ok(ids.includes('search_tools'));
    assert.ok(ids.includes('load_tool'));
    assert.equal(ids.filter((id) => id === 'search_tools' || id === 'load_tool').length, 2);
  });
});
