/**
 * #281: updateAgentHarnessConnection writes adapterConfig only, refuses non-external
 * agents, keeps a stored token when the token field is left blank, and drops the token
 * on a switch back to local mode. cloneAgent(copyCredentials:false) strips the bind's
 * apiToken like the other integration secrets.
 * Real lib/agents.ts; @tourbillon/db and heavy deps mocked (agents-set-active.test.ts pattern).
 */
import { describe, it, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

type Row = Record<string, unknown>;
let findQueue: (Row | null)[];
let setPayloads: Row[];
let insertPayloads: Row[];
let updateAgentHarnessConnection: typeof import('./agents').updateAgentHarnessConnection;
let cloneAgent: typeof import('./agents').cloneAgent;
let AgentValidationError: typeof import('./agents').AgentValidationError;
let updateAgentModelSettings: typeof import('./agents').updateAgentModelSettings;
let updateAgentCapabilities: typeof import('./agents').updateAgentCapabilities;
let updateAgentCodeExecution: typeof import('./agents').updateAgentCodeExecution;
let updateAgentInstructions: typeof import('./agents').updateAgentInstructions;
let updateAgentModel: typeof import('./agents').updateAgentModel;
let updateAgentBudget: typeof import('./agents').updateAgentBudget;
let updateAgentObservationalMemory: typeof import('./agents').updateAgentObservationalMemory;

const HERMES_REMOTE_ROW: Row = {
  id: 'agent-1',
  companyId: 'company-1',
  name: 'Field Eng',
  title: 'Engineer',
  role: 'engineer',
  urlKey: 'field-eng',
  adapterType: 'harness_local',
  adapterConfig: {
    harness: 'hermes',
    mode: 'remote',
    harnessBaseUrl: 'https://h.example',
    apiToken: 'stored-token-1234567890',
  },
  providerId: null,
  modelId: null,
  runtimeConfig: { heartbeat: { enabled: false } },
  assignedSkills: ['control-plane'],
  assignedToolsets: ['comments'],
  mcpServerIds: [],
};

describe('#281 updateAgentHarnessConnection', () => {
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
          updateAgentRuntimeConfigKeys: async (_id: string, _merge: unknown, rowCols: Row) => {
            setPayloads.push(rowCols ?? {});
            return { id: 'agent-1' };
          },
          db: {
            query: {
              companies: { findFirst: async () => ({ id: 'company-1' }) },
              agents: { findFirst: async () => findQueue.shift() ?? null },
            },
            insert: () => ({
              values: (payload: Row) => {
                insertPayloads.push(payload);
                return { returning: async () => [{ id: 'agent-clone', ...payload }] };
              },
            }),
            update: () => ({
              set: (payload: Row) => {
                setPayloads.push(payload);
                return {
                  where: () => ({
                    returning: async () =>
                      setPayloads.length > 0
                        ? [{ ...HERMES_REMOTE_ROW, ...payload }]
                        : [],
                  }),
                };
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
          getActiveCompany: async () => ({ id: 'company-1' }),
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
    ({
      updateAgentHarnessConnection,
      cloneAgent,
      AgentValidationError,
      updateAgentModelSettings,
      updateAgentCapabilities,
      updateAgentCodeExecution,
      updateAgentInstructions,
      updateAgentModel,
      updateAgentBudget,
      updateAgentObservationalMemory,
    } = await import('./agents'));
  });

  beforeEach(() => {
    findQueue = [];
    setPayloads = [];
    insertPayloads = [];
  });

  it('blank token on a remote save keeps the stored token', async () => {
    findQueue = [{ ...HERMES_REMOTE_ROW }];
    await updateAgentHarnessConnection('agent-1', {
      kind: 'hermes',
      mode: 'remote',
      harnessBaseUrl: 'https://h.example',
      apiToken: '   ',
    });
    assert.equal(setPayloads.length, 1);
    const bind = setPayloads[0].adapterConfig as Row;
    assert.equal(bind.apiToken, 'stored-token-1234567890');
    assert.ok(setPayloads[0].updatedAt instanceof Date);
    // adapterConfig + updatedAt only — identity/wake policy untouched.
    assert.deepEqual(Object.keys(setPayloads[0]).sort(), ['adapterConfig', 'updatedAt']);
  });

  it('a typed token replaces the stored one', async () => {
    findQueue = [{ ...HERMES_REMOTE_ROW }];
    await updateAgentHarnessConnection('agent-1', {
      kind: 'hermes',
      mode: 'remote',
      harnessBaseUrl: 'https://h.example',
      apiToken: 'fresh-token-1234567890',
    });
    const bind = setPayloads[0].adapterConfig as Row;
    assert.equal(bind.apiToken, 'fresh-token-1234567890');
  });

  it('switching to local mode drops the token', async () => {
    findQueue = [{ ...HERMES_REMOTE_ROW }];
    await updateAgentHarnessConnection('agent-1', {
      kind: 'hermes',
      mode: 'local',
      command: 'hermes run --in -',
    });
    const bind = setPayloads[0].adapterConfig as Row;
    assert.equal(bind.mode, 'local');
    assert.equal('apiToken' in bind, false);
  });

  it('refuses the in-product harness agent (adapterConfig { provider })', async () => {
    findQueue = [
      {
        ...HERMES_REMOTE_ROW,
        adapterConfig: { provider: 'lmstudio' },
      },
    ];
    await assert.rejects(
      () =>
        updateAgentHarnessConnection('agent-1', {
          kind: 'hermes',
          mode: 'local',
          command: 'hermes',
        }),
      (err: unknown) => err instanceof AgentValidationError,
    );
    assert.deepEqual(setPayloads, []);
  });

  it('refuses a native agent and writes nothing', async () => {
    findQueue = [{ ...HERMES_REMOTE_ROW, adapterType: 'lmstudio' }];
    await assert.rejects(
      () =>
        updateAgentHarnessConnection('agent-1', {
          kind: 'hermes',
          mode: 'local',
          command: 'hermes',
        }),
      (err: unknown) => err instanceof AgentValidationError,
    );
    assert.deepEqual(setPayloads, []);
  });

  it('refuses an unknown agent', async () => {
    findQueue = [];
    await assert.rejects(
      () =>
        updateAgentHarnessConnection('missing', {
          kind: 'hermes',
          mode: 'local',
          command: 'hermes',
        }),
      /Agent not found/,
    );
    assert.deepEqual(setPayloads, []);
  });

  it('refuses an invalid remote draft (no base URL) and writes nothing', async () => {
    findQueue = [{ ...HERMES_REMOTE_ROW }];
    await assert.rejects(
      () =>
        updateAgentHarnessConnection('agent-1', {
          kind: 'hermes',
          mode: 'remote',
          harnessBaseUrl: '',
        }),
      (err: unknown) => err instanceof AgentValidationError,
    );
    assert.deepEqual(setPayloads, []);
  });
});

describe('#281 cloneAgent harness credentials', () => {
  beforeEach(() => {
    findQueue = [];
    setPayloads = [];
    insertPayloads = [];
  });

  const cloneInput = {
    sourceAgentId: 'agent-1',
    name: 'Field Eng 2',
    urlKey: 'field-eng-2',
  };

  it('copyCredentials=false strips the bind apiToken', async () => {
    findQueue = [{ ...HERMES_REMOTE_ROW }, null]; // source, then duplicate check
    await cloneAgent({ ...cloneInput, copyCredentials: false });
    assert.equal(insertPayloads.length, 1);
    const bind = insertPayloads[0].adapterConfig as Row;
    assert.equal('apiToken' in bind, false);
    // the rest of the bind survives so the clone still points at the harness
    assert.equal(bind.harness, 'hermes');
    assert.equal(bind.harnessBaseUrl, 'https://h.example');
  });

  it('copyCredentials=true keeps the bind intact', async () => {
    findQueue = [{ ...HERMES_REMOTE_ROW }, null];
    await cloneAgent({ ...cloneInput });
    const bind = insertPayloads[0].adapterConfig as Row;
    assert.equal(bind.apiToken, 'stored-token-1234567890');
  });

  it('stripping leaves a non-harness adapterConfig untouched', async () => {
    findQueue = [
      { ...HERMES_REMOTE_ROW, adapterType: 'lmstudio', adapterConfig: { someKey: 'value' } },
      null,
    ];
    await cloneAgent({ ...cloneInput, copyCredentials: false });
    const cfg = insertPayloads[0].adapterConfig as Row;
    assert.deepEqual(cfg, { someKey: 'value' });
  });
});

describe('#281 native-surface guards', () => {
  beforeEach(() => {
    findQueue = [];
    setPayloads = [];
    insertPayloads = [];
  });

  const refuses = async (label: string, call: () => Promise<unknown>) => {
    findQueue = [{ ...HERMES_REMOTE_ROW }];
    await assert.rejects(
      call,
      (err: unknown) =>
        err instanceof AgentValidationError && /External harness agents do not support/.test(err.message),
      label,
    );
    assert.deepEqual(setPayloads, [], `${label} must not write`);
  };

  it('rejects every hidden native surface for an external agent', async () => {
    await refuses('model settings', () => updateAgentModelSettings('agent-1', {}));
    await refuses(
      'capabilities',
      () => updateAgentCapabilities('agent-1', { toolsets: [], assignedTools: [], assignedSkills: [] }),
    );
    await refuses(
      'code execution',
      () => updateAgentCodeExecution('agent-1', { runtimeType: 'agent', codeExecutionEnabled: false }),
    );
    await refuses('instructions', () => updateAgentInstructions('agent-1', { soulMd: 'x' }));
    await refuses('model', () => updateAgentModel('agent-1', { modelId: 'm' }));
    await refuses('budget', () => updateAgentBudget('agent-1', { budgetMonthlyTokens: 100, enforce: true }));
    await refuses('om', () => updateAgentObservationalMemory('agent-1', { mode: 'on' }));
  });

  it('the runtime switch cannot wipe a stored bind', async () => {
    findQueue = [{ ...HERMES_REMOTE_ROW }];
    await assert.rejects(
      () => updateAgentCodeExecution('agent-1', { runtimeType: 'harness', codeExecutionEnabled: true }),
      (err: unknown) => err instanceof AgentValidationError,
    );
    assert.deepEqual(setPayloads, []);
  });

  it('native agents are unaffected by the guards', async () => {
    findQueue = [{ ...HERMES_REMOTE_ROW, adapterType: 'lmstudio', adapterConfig: {} }];
    const updated = await updateAgentBudget('agent-1', { budgetMonthlyTokens: 5000, enforce: false });
    assert.ok(updated);
    assert.equal(setPayloads.length, 1);
    assert.equal(setPayloads[0].budgetMonthlyTokens, 5000);
  });
});
