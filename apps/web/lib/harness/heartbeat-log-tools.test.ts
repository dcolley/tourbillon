/**
 * #343 heartbeat log tools — service-free harness pins.
 *
 * Own-scope only, concierge same-company (including a reports-to chain), other company denied,
 * text size cap, and secrets absent from the tool result. The store returns a superset so a
 * tool that trusts the query and skips its own filter goes red.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CONTROL_PLANE_TOOLS } from '../../../../packages/mastra/src/tools/control-plane-tools';
import {
  HEARTBEAT_LOG_TEXT_MAX_CHARS,
  HEARTBEAT_SUMMARY_MAX_CHARS,
  getHeartbeatLogTool,
  listMyHeartbeatsTool,
  withHeartbeatLogStore,
  type HeartbeatLogAgent,
  type HeartbeatLogEvent,
  type HeartbeatLogRun,
  type HeartbeatLogStore,
} from '../../../../packages/mastra/src/tools/heartbeat-log-tools';

const SECRET = 'sk-live-HEARTBEAT-LOG-SECRET-343';
const JWT = 'jwt-live-SHOULD-NOT-LEAK-343';
const TAVILY = 'tvly-company-secret-343-aaaa';
const SNAPSHOT_JWT = 'snapshot-jwt-value-SHOULD-NOT-LEAK';
const PAYLOAD_MARKER = 'PAYLOAD_MARKER_343';
const PAYLOAD_KEY = 'payload-api-key-SHOULD-NOT-LEAK-343';
const FAILURE = 'attempt budget exhausted — worker died';
const CEO_MARKER = 'CEO_PRIVATE_LOG_343';
const PEER_MARKER = 'PEER_ONLY_LOG_343';
const FOREIGN_MARKER = 'FOREIGN_COMPANY_LOG_LINE_343';
const FOREIGN_SECRET = 'foreign-secret-value-343-xxxx';

const t0 = new Date('2026-11-06T09:00:00.000Z');
const t1 = new Date('2026-11-06T10:00:00.000Z');
const t2 = new Date('2026-11-06T11:00:00.000Z');

function agent(
  id: string,
  companyId: string,
  reportsToId: string | null,
  secrets: Record<string, string>,
): HeartbeatLogAgent {
  return {
    id,
    companyId,
    reportsToId,
    runtimeConfig: { secrets },
  };
}

const agents: HeartbeatLogAgent[] = [
  agent('ceo', 'co-a', null, { OPENAI_API_KEY: SECRET }),
  agent('eng', 'co-a', 'ceo', { RUN_JWT: JWT }),
  agent('eng2', 'co-a', 'eng', {}),
  agent('peer', 'co-a', null, {}),
  agent('foreign', 'co-b', 'ceo', { FOREIGN_KEY: FOREIGN_SECRET }),
];

const longError = `${FAILURE} token=${SECRET} Bearer ${JWT} company=${TAVILY} ${'A'.repeat(50_000)}`;

const runs: HeartbeatLogRun[] = [
  {
    id: 'run-ceo',
    companyId: 'co-a',
    agentId: 'ceo',
    invocationSource: 'on_demand',
    status: 'succeeded',
    errorText: CEO_MARKER,
    startedAt: t0,
    finishedAt: t1,
    contextSnapshot: { kind: 'heartbeat', wakeReason: 'on_demand' },
  },
  {
    id: 'run-eng',
    companyId: 'co-a',
    agentId: 'eng',
    invocationSource: 'task',
    status: 'failed',
    errorText: longError,
    startedAt: t1,
    finishedAt: t2,
    contextSnapshot: {
      kind: 'task',
      wakeReason: 'task',
      chatTaskId: 'task-1',
      taskId: 'issue-1',
      shortLivedJwt: SNAPSHOT_JWT,
      wakePayloadJson: { apiKey: PAYLOAD_KEY, note: PAYLOAD_MARKER },
      approvalNote: `note ${SECRET}`,
    },
  },
  {
    id: 'run-eng2',
    companyId: 'co-a',
    agentId: 'eng2',
    invocationSource: 'assignment',
    status: 'failed',
    errorText: 'grandchild run failed',
    startedAt: t2,
    finishedAt: t2,
    contextSnapshot: { kind: 'heartbeat' },
  },
  {
    id: 'run-peer',
    companyId: 'co-a',
    agentId: 'peer',
    invocationSource: 'timer',
    status: 'failed',
    errorText: PEER_MARKER,
    startedAt: t1,
    finishedAt: t2,
    contextSnapshot: {},
  },
  {
    id: 'run-foreign',
    companyId: 'co-b',
    agentId: 'foreign',
    invocationSource: 'task',
    status: 'failed',
    errorText: `${FOREIGN_MARKER} ${FOREIGN_SECRET}`,
    startedAt: t2,
    finishedAt: t2,
    contextSnapshot: { kind: 'task' },
  },
];

const events: HeartbeatLogEvent[] = [
  {
    id: 'ev-eng',
    companyId: 'co-a',
    heartbeatRunId: 'run-eng',
    eventType: 'tool_call',
    name: 'tool',
    status: 'error',
    toolId: 'updateIssue',
    inputPreview: 'checkout',
    outputPreview: `stdout token=${SECRET}`,
    errorText: `step failed ${JWT}`,
    durationMs: 12,
    occurredAt: t2,
  },
  {
    id: 'ev-foreign-on-eng-id',
    companyId: 'co-b',
    heartbeatRunId: 'run-eng',
    eventType: 'error',
    name: 'leak',
    status: 'error',
    toolId: null,
    inputPreview: null,
    outputPreview: FOREIGN_MARKER,
    errorText: FOREIGN_SECRET,
    durationMs: 1,
    occurredAt: t2,
  },
];

function memoryStore(): HeartbeatLogStore {
  return {
    async getAgent(id) {
      return agents.find((row) => row.id === id) ?? null;
    },
    async listAgentsInCompany(companyId) {
      return agents
        .filter((row) => row.companyId === companyId)
        .map(({ id, companyId: company, reportsToId }) => ({ id, companyId: company, reportsToId }));
    },
    async companySettings(companyId) {
      if (companyId === 'co-a') return { tavilyApiKey: TAVILY };
      return {};
    },
    async listRuns() {
      return runs;
    },
    async getRun(runId) {
      return runs.find((row) => row.id === runId) ?? null;
    },
    async listEvents() {
      return events;
    },
  };
}

function throwingStore(): HeartbeatLogStore {
  const boom = async () => {
    throw new Error('store should not be read');
  };
  return {
    getAgent: boom,
    listAgentsInCompany: boom,
    companySettings: boom,
    listRuns: boom,
    getRun: boom,
    listEvents: boom,
  };
}

async function call(
  tool: object,
  input: unknown,
  ctx: Record<string, unknown>,
  store: HeartbeatLogStore = memoryStore(),
): Promise<Record<string, unknown>> {
  const execute = (tool as { execute: (input: unknown, ctx: unknown) => Promise<unknown> }).execute;
  return withHeartbeatLogStore(store, async () => {
    const result = await execute(input, { requestContext: ctx });
    return result as Record<string, unknown>;
  });
}

const workerCtx = { agentId: 'eng', companyId: 'co-a', runId: '11111111-1111-4111-8111-111111111111' };
const conciergeCtx = { agentId: 'ceo', companyId: 'co-a', runId: 'chat-ceo', concierge: true };

function textOf(result: unknown): string {
  return JSON.stringify(result);
}

describe('#343 heartbeat log tools', () => {
  it('registers read-only tools on the control plane', () => {
    assert.equal(listMyHeartbeatsTool.id, 'listMyHeartbeats');
    assert.equal(getHeartbeatLogTool.id, 'getHeartbeatLog');
    assert.equal(CONTROL_PLANE_TOOLS.listMyHeartbeatsTool, listMyHeartbeatsTool);
    assert.equal(CONTROL_PLANE_TOOLS.getHeartbeatLogTool, getHeartbeatLogTool);
    assert.match(listMyHeartbeatsTool.description ?? '', /Read-only/);
    assert.match(getHeartbeatLogTool.description ?? '', /Read-only/);
    assert.match(listMyHeartbeatsTool.description ?? '', /status tick/);
    assert.match(getHeartbeatLogTool.description ?? '', /status tick/);
    assert.ok(HEARTBEAT_SUMMARY_MAX_CHARS <= 1_000);
    assert.ok(HEARTBEAT_LOG_TEXT_MAX_CHARS <= 4_000);
  });

  it('own-scope only: a company agent sees its runs and not another agent or company', async () => {
    const list = await call(listMyHeartbeatsTool, {}, workerCtx);
    const ids = (list.heartbeats as Array<{ id: string }>).map((row) => row.id);
    assert.deepEqual(ids, ['run-eng']);
    assert.equal(list.agentId, 'eng');
    assert.doesNotMatch(textOf(list), new RegExp(CEO_MARKER));
    assert.doesNotMatch(textOf(list), new RegExp(PEER_MARKER));
    assert.doesNotMatch(textOf(list), new RegExp(FOREIGN_MARKER));

    const other = await call(listMyHeartbeatsTool, { agentId: 'ceo' }, workerCtx);
    assert.equal(other.error, 'forbidden');
    assert.equal(other.code, 'own_scope_only');
    assert.equal(other.heartbeats, undefined);
    assert.doesNotMatch(textOf(other), new RegExp(CEO_MARKER));

    const foreign = await call(getHeartbeatLogTool, { runId: 'run-foreign' }, workerCtx);
    assert.equal(foreign.error, 'forbidden');
    assert.equal(foreign.code, 'cross_company');
    assert.equal(foreign.run, undefined);
    assert.doesNotMatch(textOf(foreign), new RegExp(FOREIGN_MARKER));
    assert.doesNotMatch(textOf(foreign), new RegExp(FOREIGN_SECRET));

    const peer = await call(getHeartbeatLogTool, { runId: 'run-peer' }, workerCtx);
    assert.equal(peer.error, 'forbidden');
    assert.equal(peer.code, 'own_scope_only');
    assert.doesNotMatch(textOf(peer), new RegExp(PEER_MARKER));
  });

  it('concierge same-company: managed agents, including a reports-to chain, are readable', async () => {
    const direct = await call(listMyHeartbeatsTool, { agentId: 'eng' }, conciergeCtx);
    assert.equal(direct.error, undefined);
    const ids = (direct.heartbeats as Array<{ id: string; error: string | null }>).map((row) => row.id);
    assert.deepEqual(ids, ['run-eng']);
    assert.match(textOf(direct), new RegExp(FAILURE));
    assert.doesNotMatch(textOf(direct), new RegExp(PEER_MARKER));
    assert.doesNotMatch(textOf(direct), new RegExp(FOREIGN_MARKER));

    const log = await call(getHeartbeatLogTool, { runId: 'run-eng' }, conciergeCtx);
    assert.equal(log.error, undefined);
    const run = log.run as { error: string; chatTaskId?: string; status: string };
    assert.equal(run.status, 'failed');
    assert.match(run.error, new RegExp(FAILURE));
    assert.equal(run.chatTaskId, 'task-1');
    const steps = log.steps as Array<{ toolId: string | null; output: string | null }>;
    assert.equal(steps.length, 1);
    assert.equal(steps[0]?.toolId, 'updateIssue');

    const grandchild = await call(getHeartbeatLogTool, { runId: 'run-eng2' }, conciergeCtx);
    assert.equal(grandchild.error, undefined);
    assert.match(textOf(grandchild), /grandchild run failed/);

    const unmanaged = await call(listMyHeartbeatsTool, { agentId: 'peer' }, conciergeCtx);
    assert.equal(unmanaged.error, 'forbidden');
    assert.equal(unmanaged.code, 'not_managed');
    assert.doesNotMatch(textOf(unmanaged), new RegExp(PEER_MARKER));

    const own = await call(listMyHeartbeatsTool, {}, conciergeCtx);
    assert.deepEqual(
      (own.heartbeats as Array<{ id: string }>).map((row) => row.id),
      ['run-ceo'],
    );
  });

  it('other company is denied even when reportsTo points at the concierge', async () => {
    const listed = await call(listMyHeartbeatsTool, { agentId: 'foreign' }, conciergeCtx);
    assert.equal(listed.error, 'forbidden');
    assert.equal(listed.code, 'cross_company');
    assert.equal(listed.heartbeats, undefined);
    assert.doesNotMatch(textOf(listed), new RegExp(FOREIGN_MARKER));
    assert.doesNotMatch(textOf(listed), new RegExp(FOREIGN_SECRET));

    const log = await call(getHeartbeatLogTool, { runId: 'run-foreign' }, conciergeCtx);
    assert.equal(log.error, 'forbidden');
    assert.equal(log.code, 'cross_company');
    assert.equal(log.run, undefined);
    assert.equal(log.steps, undefined);
    assert.doesNotMatch(textOf(log), new RegExp(FOREIGN_MARKER));
    assert.doesNotMatch(textOf(log), new RegExp(FOREIGN_SECRET));
  });

  it('size limit: log text is truncated to the cap', async () => {
    const log = await call(getHeartbeatLogTool, { runId: 'run-eng' }, workerCtx);
    const run = log.run as { error: string; truncated: boolean };
    assert.equal(log.truncated, true);
    assert.equal(run.truncated, true);
    assert.ok(run.error.length <= HEARTBEAT_LOG_TEXT_MAX_CHARS);
    assert.ok(run.error.length < longError.length);
    assert.equal(textOf(log).includes('A'.repeat(5_000)), false);

    const list = await call(listMyHeartbeatsTool, {}, workerCtx);
    const row = (list.heartbeats as Array<{ error: string; summary: string }>)[0];
    assert.ok(row);
    assert.ok(row.error.length <= HEARTBEAT_SUMMARY_MAX_CHARS);
    assert.ok(row.summary.length <= HEARTBEAT_SUMMARY_MAX_CHARS);
  });

  it('secret is not present in output', async () => {
    const log = await call(getHeartbeatLogTool, { runId: 'run-eng' }, conciergeCtx);
    const body = textOf(log);
    assert.equal(log.error, undefined);
    assert.match(body, new RegExp(FAILURE));
    for (const secret of [SECRET, JWT, TAVILY, SNAPSHOT_JWT, PAYLOAD_MARKER, PAYLOAD_KEY, FOREIGN_SECRET]) {
      assert.equal(body.includes(secret), false, secret);
    }
    assert.equal(body.includes('shortLivedJwt'), false);
    assert.equal(body.includes('wakePayloadJson'), false);
    assert.match(body, /\[REDACTED:OPENAI_API_KEY\]/);
    assert.match(body, /\[REDACTED:RUN_JWT\]/);
    assert.match(body, /\[REDACTED:tavilyApiKey\]/);
  });

  it('missing scope reads nothing', async () => {
    const result = await call(listMyHeartbeatsTool, {}, { runId: 'chat-ceo', concierge: true }, throwingStore());
    assert.equal(result.error, 'missing_scope');
  });
});
