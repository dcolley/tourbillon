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
    assert.ok(full.count > 10, 'sanity: engineer assembly includes the control-plane set');
    assert.ok(step.count < full.count, `step ${step.count} schemas must be fewer than full ${full.count}`);
    assert.ok(step.bytes < full.bytes);
    assert.ok(
      !Object.values(stepTools).some((tool) => (tool as { id?: string }).id === 'addComment'),
      'addComment is permitted but not core, so step 0 must omit its schema',
    );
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
