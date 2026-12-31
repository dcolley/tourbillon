/**
 * #392 B1/B2 — the wake-runner budget snapshot must count core schemas plus
 * search_tools and load_tool.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assembleAgentTools, heartbeatStepZeroBudgetTools, prepareOnDemandTools } from '@tourbillon/mastra';

process.env.DATABASE_URL ??= 'postgres://ci:ci@127.0.0.1:1/unused';

const WAKE_RUNNER_SRC = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'wake-runner.ts'), 'utf8');

function engineerRecord() {
  return {
    id: 'agent-392-budget',
    companyId: 'company-392-budget',
    name: 'Engineer',
    urlKey: 'eng-budget',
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

describe('#392 wake-runner budget snapshot', () => {
  it('persistContextBudgetSnapshot counts core tools plus search_tools and load_tool', async () => {
    assert.match(
      WAKE_RUNNER_SRC,
      /toolSchemas = heartbeatStepZeroBudgetTools\(agentRecord, tools\);/,
      'wake-runner must count the step-0 core set plus the two meta-tools',
    );

    const record = engineerRecord();
    const tools = await assembleAgentTools(record);
    const prepared = prepareOnDemandTools(record, tools);
    const snapshot = heartbeatStepZeroBudgetTools(record, tools);
    const ids = snapshot.map((tool) => (tool as { id?: string; name?: string }).id ?? (tool as { name?: string }).name);

    assert.equal(
      snapshot.length,
      Object.keys(prepared.agentTools).length + 2,
      'snapshot count must be core schemas plus search_tools and load_tool',
    );
    assert.ok(ids.includes('search_tools'));
    assert.ok(ids.includes('load_tool'));
  });
});
