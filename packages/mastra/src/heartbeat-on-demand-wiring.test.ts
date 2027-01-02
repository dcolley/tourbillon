/**
 * #392 M15/M15b — heartbeat factories must register only the core tool schemas
 * and prepend the on-demand processors. Service-free via the assembly deps seam.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Memory } from '@mastra/memory';
import type { Agent as AgentRecord, LlmProvider } from '@tourbillon/db';
import { assembleAgentTools, createAgentWithSkills } from './agent-factory';
import { buildControllerModes } from './controller-config';
import { prepareOnDemandTools } from './tool-search';

process.env.DATABASE_URL ??= 'postgres://ci:ci@127.0.0.1:1/unused';

const providerRow = {
  id: 'prov-392-heartbeat',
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
    storage: { id: 'heartbeat-392-mem', getStore: async () => undefined } as never,
    options: { lastMessages: 20 },
  });
  return {
    getMemory: async () => memory,
    resolveProviderRow: async () => ({ row: providerRow, fallbackFrom: null }),
  };
}

function engineerRecord(): AgentRecord {
  return {
    id: 'agent-392-heartbeat',
    companyId: 'company-392-heartbeat',
    name: 'Engineer',
    urlKey: 'eng-392-heartbeat',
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

async function registeredToolKeys(agent: { listTools: (opts?: unknown) => Promise<Record<string, unknown>> }) {
  return Object.keys(await agent.listTools());
}

async function processorIds(agent: { listConfiguredInputProcessors: () => Promise<Array<{ id?: string }>> }) {
  return (await agent.listConfiguredInputProcessors()).map((processor) => processor.id);
}

function assertOnDemandProcessors(ids: Array<string | undefined>, label: string) {
  assert.equal(ids[0], 'snapshot-always-visible-request-tools', `${label} must prepend the snapshot processor`);
  assert.equal(ids[1], 'tool-search', `${label} must prepend tool-search`);
  assert.equal(ids[2], 'restore-core-tools', `${label} must prepend restore-core-tools`);
  assert.equal(ids[3], 'tool-schema-stats', `${label} must prepend tool-schema-stats`);
  assert.ok(ids.includes('token-limiter'), `${label} must keep the heartbeat limiter after the on-demand processors`);
}

describe('#392 heartbeat on-demand wiring', () => {
  it('createAgentWithSkills registers only core schemas and prepends on-demand processors', async () => {
    const record = engineerRecord();
    const assembled = await assembleAgentTools(record);
    const prepared = prepareOnDemandTools(record, assembled);
    const agent = await createAgentWithSkills(record, undefined, stubDeps());
    const registered = await registeredToolKeys(agent as never);

    assert.deepEqual(registered.sort(), Object.keys(prepared.agentTools).sort());
    assert.ok(!registered.includes('addCommentTool'), 'non-core addComment must stay off the durable Agent');
    assert.ok(registered.length < Object.keys(assembled).length);
    assertOnDemandProcessors(await processorIds(agent as never), 'createAgentWithSkills');
  });

  it('buildControllerModes registers only core schemas and prepends on-demand processors', async () => {
    const record = engineerRecord();
    const assembled = await assembleAgentTools(record);
    const prepared = prepareOnDemandTools(record, assembled, { controllerBuiltins: true });
    const { agent } = await buildControllerModes(record, undefined, stubDeps());
    const registered = await registeredToolKeys(agent as never);

    assert.deepEqual(registered.sort(), Object.keys(prepared.agentTools).sort());
    assert.ok(!registered.includes('addCommentTool'), 'non-core addComment must stay off the controller backing Agent');
    assert.ok(registered.length < Object.keys(assembled).length);
    assertOnDemandProcessors(await processorIds(agent as never), 'buildBackingAgent');
  });
});
