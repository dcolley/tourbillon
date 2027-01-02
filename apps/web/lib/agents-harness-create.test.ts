/**
 * #281: createAgent with a `harness` input inserts an external-harness agent —
 * bind in adapterConfig, provider/model/instructions/skills/code-execution stripped —
 * and refuses malformed binds without writing. Native creates are unaffected.
 * Real lib/agents.ts; @tourbillon/db and heavy runtime deps are mocked
 * (convention from agents-set-active.test.ts).
 */
import { describe, it, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

type Row = Record<string, unknown>;
let insertPayloads: Row[];
let companiesFound: Row | null;

const COMPANY = { id: 'company-1' };

describe('#281 createAgent external harness', () => {
  let createAgent: typeof import('./agents').createAgent;
  let AgentValidationError: typeof import('./agents').AgentValidationError;

  before(async () => {
    const Module = require('module');
    const originalRequire = Module.prototype.require;
    Module.prototype.require = function (this: { filename?: string }, id: string) {
      const fromAgents = this.filename?.endsWith('/lib/agents.ts');
      if (id === '@tourbillon/db' && fromAgents) {
        return {
          agents: { id: 'id', companyId: 'companyId', urlKey: 'urlKey' },
          companies: {},
          activityLog: {},
          assertLlmProviderEnabledForCompany: async () => {},
          updateAgentRuntimeConfigKeys: async () => {},
          db: {
            query: {
              companies: { findFirst: async () => companiesFound },
              agents: { findFirst: async () => null },
            },
            insert: () => ({
              values: (payload: Row) => {
                insertPayloads.push(payload);
                return { returning: async () => [{ id: 'agent-new', ...payload }] };
              },
            }),
          },
        };
      }
      if (id === 'drizzle-orm' && fromAgents) return { eq: () => ({}), and: () => ({}) };
      if (id === '@tourbillon/mastra' && fromAgents) return { clearIdleThreadOnRuntimeSwitch: async () => {} };
      if ((id === './chat' || id === './llm-providers' || id === './company') && fromAgents) {
        return {
          invalidateChatControllerForAgent: () => {},
          getCompanyDefaultLlmProviderRecord: async () => ({ id: 'prov-1' }),
          getActiveCompany: async () => COMPANY,
        };
      }
      if (id === '@tourbillon/shared/company-workspace' && fromAgents) {
        return {
          seedAgentSkillsFromTemplates: async () => {},
          buildAssignedSkills: async () => [],
          copyAgentWorkspaceSkills: async () => {},
          discoverCompanySkillSlugs: async () => [],
        };
      }
      return originalRequire.apply(this, arguments as unknown as [string]);
    };
    ({ createAgent, AgentValidationError } = await import('./agents'));
  });

  beforeEach(() => {
    insertPayloads = [];
    companiesFound = COMPANY;
  });

  const base = { name: 'Field Eng', title: 'Engineer', role: 'engineer', companyId: 'company-1' };

  it('valid Hermes local command bind: shape of the inserted row', async () => {
    const created = await createAgent({
      ...base,
      harness: { kind: 'hermes', mode: 'local', command: 'hermes run --in -' },
    });
    assert.equal(insertPayloads.length, 1);
    const row = insertPayloads[0];
    assert.equal(row.adapterType, 'harness_local');
    assert.deepEqual(row.adapterConfig, { harness: 'hermes', mode: 'local', command: 'hermes run --in -' });
    assert.equal(row.providerId, null);
    assert.equal(row.modelId, null);
    assert.equal(row.instructionsBundleSoulMd, null);
    assert.equal(row.instructionsBundleAgentsMd, null);
    assert.deepEqual(row.assignedSkills, []);
    assert.ok(Array.isArray(row.assignedToolsets));
    assert.ok(!(row.assignedToolsets as string[]).includes('code-execution'));
    assert.equal(created.id, 'agent-new');
  });

  it('valid OpenCode remote bind: token stored in the bind verbatim', async () => {
    await createAgent({
      ...base,
      harness: {
        kind: 'opencode',
        mode: 'remote',
        harnessBaseUrl: 'https://oc.example.ts.net',
        apiToken: 'x'.repeat(16),
      },
    });
    assert.deepEqual(insertPayloads[0].adapterConfig, {
      harness: 'opencode',
      mode: 'remote',
      harnessBaseUrl: 'https://oc.example.ts.net',
      apiToken: 'x'.repeat(16),
    });
  });

  it('role toolsets are kept (callback gate needs them) even when code execution is requested', async () => {
    await createAgent({
      ...base,
      codeExecutionEnabled: true,
      harness: { kind: 'hermes', mode: 'local', command: 'hermes' },
    });
    const toolsets = insertPayloads[0].assignedToolsets as string[];
    assert.ok(toolsets.length > 0);
    assert.ok(!toolsets.includes('code-execution'));
  });

  for (const [label, harness] of [
    ['remote without apiToken', { kind: 'hermes', mode: 'remote', harnessBaseUrl: 'https://h.example' }],
    ['local without command or localBaseUrl', { kind: 'hermes', mode: 'local' }],
    ['non-loopback localBaseUrl', { kind: 'opencode', mode: 'local', localBaseUrl: 'http://203.0.113.5:4096' }],
    ['unknown harness kind', { kind: 'zephyr', mode: 'local', command: 'zephyr' }],
  ] as const) {
    it(`rejects ${label} and inserts nothing`, async () => {
      await assert.rejects(
        () => createAgent({ ...base, harness: harness as never }),
        (err: unknown) => err instanceof AgentValidationError,
      );
      assert.deepEqual(insertPayloads, []);
    });
  }

  it('native create still resolves the company provider (unchanged path)', async () => {
    await createAgent({ ...base });
    assert.equal(insertPayloads.length, 1);
    const row = insertPayloads[0];
    assert.equal(row.providerId, 'prov-1');
    assert.notEqual(row.adapterType, 'harness_local');
    assert.equal((row.adapterConfig as Row | null) && Object.keys(row.adapterConfig as object).length, 0);
  });
});
