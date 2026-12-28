/**
 * PTTP-4 (#369) N01/N02: triggerWake -> runWake copies the produced final text onto
 * WakeResult.outputText on BOTH runtime branches:
 *  - harness_local  -> harnessWakeSuccess(runId, harnessResult)        (wake-runner.ts ~:910)
 *  - durable agent  -> durableWakeSuccess(runId, durable)              (wake-runner.ts ~:927)
 * P23/P24 in wake-runner-369.test.ts exercise the pure helpers; they survive call-site
 * mutants (drop the result argument, pass a literal, etc.). These cells drive the real
 * branch code with the adapter / durable stream stubbed, so the call-site mutants die.
 * Stubbing pattern mirrors wake-runner-hermes.test.ts (Module.prototype.require, only
 * wake-runner.ts is hooked; DB via fake store; redis pub stubbed).
 */
import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import Module from 'node:module';

const SECRET = 'test-agent-token-secret-369-0123456789abcdef';
const env = process.env as Record<string, string | undefined>;
const dbRequire = createRequire(import.meta.url);
const DB_ENTRY = dbRequire.resolve('@tourbillon/db');
const realDb = dbRequire('@tourbillon/db') as Record<string, unknown>;
const realMastra = dbRequire('@tourbillon/mastra') as Record<string, unknown>;
const originalRequire = Module.prototype.require;
// Closed-port poison AFTER capturing the real modules (mirrors the hermes suite).
const savedDatabaseUrl = env.DATABASE_URL;
env.DATABASE_URL = '';

type Row = Record<string, unknown>;
type Cond = { op: 'eq'; c: string; val: unknown } | { op: 'and'; xs: Cond[] } | { op: 'other' };
const match = (r: Row, c?: Cond): boolean =>
  !c || c.op === 'other' ? true : c.op === 'eq' ? r[c.c] === c.val : c.xs.every((x) => match(r, x));
const table = (name: string) =>
  new Proxy({}, { get: (_t, prop: string) => (prop === '__table' ? name : { c: prop, t: name }) });

const store: Record<string, Row[]> = {};
let harnessCalls = 0;
let durableStreamCalls = 0;

const HARNESS_TEXT = 'HARNESS-N01-FINAL';
const DURABLE_TEXT = 'DURABLE-N02-FINAL';

describe('wake-runner PTTP-4 outputText branches (#369)', () => {
  let triggerWake: typeof import('./wake-runner').triggerWake;

  before(async () => {
    env.TOURBILLON_AGENT_TOKEN_SECRET = SECRET;
    env.INTERNAL_API_URL = 'http://localhost:3002';
    const tables = {
      agents: table('agents'),
      companies: table('companies'),
      heartbeatRuns: table('heartbeatRuns'),
      issues: table('issues'),
      costEvents: table('costEvents'),
      activityLog: table('activityLog'),
      approvals: table('approvals'),
    };
    const fakeDb = {
      query: new Proxy({}, {
        get: (_t, name: string) => ({
          findFirst: async ({ where }: { where?: Cond } = {}) => (store[name] ?? []).find((r) => match(r, where)),
        }),
      }),
      insert: (t: { __table: string }) => ({
        values: async (row: Row) => {
          (store[t.__table] ??= []).push({ ...row });
        },
      }),
      update: (t: { __table: string }) => ({
        set: (patch: Row) => ({
          where: async (where: Cond) => {
            for (const r of store[t.__table] ?? []) {
              if (!match(r, where)) continue;
              const { contextSnapshot: _skip, ...rest } = patch;
              void _skip;
              Object.assign(r, rest);
            }
          },
        }),
      }),
    };
    const dbStub = new Proxy(
      {
        db: fakeDb,
        ...tables,
        getLlmProviderRowById: async () => null,
        detectTruncatedGeneration: async () => ({ truncated: false }),
        releaseStaleCheckoutLocksForRun: async () => 0,
      } as Record<string, unknown>,
      {
        get(target, prop: string) {
          if (prop in target) return target[prop];
          return realDb[prop];
        },
        has(target, prop: string) {
          return prop in target || prop in realDb;
        },
      },
    );
    // Dynamic `await import('@tourbillon/db')` from wake-runner bypasses the hook; seed cache.
    dbRequire.cache[DB_ENTRY] = {
      id: DB_ENTRY,
      filename: DB_ENTRY,
      loaded: true,
      exports: dbStub,
      children: [],
      paths: [],
    } as unknown as NodeJS.Require['cache'][string];

    const mastraStub = new Proxy(
      {
        persistDurableRunId: async () => undefined,
        createDurableAgentWithSkills: async () => ({
          stream: async () => {
            durableStreamCalls += 1;
            return {
              runId: 'durable-run-369',
              output: { text: Promise.resolve(DURABLE_TEXT) },
              cleanup: () => undefined,
            };
          },
        }),
      } as Record<string, unknown>,
      {
        get(target, prop: string) {
          if (prop in target) return target[prop];
          return realMastra[prop];
        },
        has(target, prop: string) {
          return prop in target || prop in realMastra;
        },
      },
    );

    Module.prototype.require = function (this: { filename?: string }, id: string) {
      if (!this?.filename?.endsWith('wake-runner.ts')) {
        return originalRequire.apply(this, arguments as unknown as [string]);
      }
      if (id === '@tourbillon/db') {
        return dbStub;
      }
      if (id === '@tourbillon/mastra') {
        return mastraStub;
      }
      if (id === 'drizzle-orm') {
        return {
          eq: (col: { c: string }, val: unknown) => ({ op: 'eq', c: col.c, val }),
          and: (...xs: Cond[]) => ({ op: 'and', xs }),
          sql: () => ({ op: 'other' }),
          lt: () => ({ op: 'other' }),
        };
      }
      if (id === './redis-pub' || id.endsWith('/redis-pub')) {
        return { redisPub: { publish: async () => 1 } };
      }
      if (id === './park-helpers' || id.endsWith('/park-helpers')) {
        return {
          findIssueToPark: async () => null,
          hasMaterialWork: async () => false,
          shouldParkIssue: () => false,
        };
      }
      if (id === './adapters/harness-adapter' || id.endsWith('/adapters/harness-adapter')) {
        return {
          runWithHarness: async () => {
            harnessCalls += 1;
            return {
              threadId: 'hb-run-369',
              inputTokens: 5,
              outputTokens: 7,
              finishReason: 'complete',
              outputText: HARNESS_TEXT,
            };
          },
        };
      }
      if (id === './adapters/hermes-adapter' || id.endsWith('/adapters/hermes-adapter')) {
        return { dispatchHermesHeartbeat: async () => { throw new Error('unexpected hermes dispatch'); } };
      }
      if (id === './adapters/opencode-adapter' || id.endsWith('/adapters/opencode-adapter')) {
        return { dispatchOpencodeHeartbeat: async () => { throw new Error('unexpected opencode dispatch'); } };
      }
      return originalRequire.apply(this, arguments as unknown as [string]);
    };
    ({ triggerWake } = await import('./wake-runner'));
  });

  after(() => {
    Module.prototype.require = originalRequire;
    env.DATABASE_URL = savedDatabaseUrl;
  });

  const baseAgent = (id: string, adapterType: string): Row => ({
    id,
    companyId: 'company-1',
    name: 'Branch Agent',
    urlKey: `branch-${id}`,
    status: 'active',
    adapterType,
    adapterConfig: {},
    modelId: 'local/model',
    providerId: null,
    runtimeConfig: { timeout: { heartbeatSec: 300 } },
    budgetMonthlyTokens: 1_000_000,
    spentMonthlyTokens: 0,
  });

  beforeEach(() => {
    harnessCalls = 0;
    durableStreamCalls = 0;
    store.agents = [];
    store.companies = [{ id: 'company-1', status: 'active' }];
    store.heartbeatRuns = [];
    store.issues = [];
    store.costEvents = [];
    store.activityLog = [];
  });

  it('harness_local branch: WakeResult.outputText is the harness final text (N01)', async () => {
    store.agents = [baseAgent('agent-h', 'harness_local')];
    const result = await triggerWake({
      agentId: 'agent-h',
      companyId: 'company-1',
      invocationSource: 'on_demand',
      wakeReason: 'on_demand',
    } as never);
    assert.equal(harnessCalls, 1);
    assert.equal(result.status, 'succeeded');
    assert.equal(result.outputText, HARNESS_TEXT);
  });

  it('durable branch: WakeResult.outputText is the streamed final text (N02)', async () => {
    store.agents = [baseAgent('agent-d', 'lmstudio')];
    const result = await triggerWake({
      agentId: 'agent-d',
      companyId: 'company-1',
      invocationSource: 'on_demand',
      wakeReason: 'on_demand',
    } as never);
    assert.equal(durableStreamCalls, 1);
    assert.equal(result.status, 'succeeded');
    assert.equal(result.outputText, DURABLE_TEXT);
  });
});
