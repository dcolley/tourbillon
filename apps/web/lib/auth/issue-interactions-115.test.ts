/**
 * #115: requestConfirmation POSTs /api/issues/:id/interactions.
 *
 * The tool's fetch is dispatched at the real route (in-memory db, real signed-token auth).
 * A valid token for the issue's company creates the confirmation. No token, a token from a
 * foreign company, and an issue that belongs to another company are denied and write nothing.
 */
import { describe, it, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { NextRequest } from 'next/server';
import { ASSIGNABLE_TOOLS } from '../../../../packages/mastra/src/tools/assignable-tools';

const SECRET = 'test-agent-token-secret-115-0123456789abcdef';
const env = process.env as Record<string, string | undefined>;

type Row = Record<string, unknown>;
type Cond = { op: 'eq'; c: string; val: unknown } | { op: 'and'; xs: Cond[] };
const store: Record<string, Row[]> = {};
let seq = 0;
const match = (r: Row, c?: Cond): boolean =>
  !c ? true : c.op === 'eq' ? r[c.c] === c.val : c.xs.every((x) => match(r, x));
const table = (name: string) =>
  new Proxy({}, { get: (_t, prop: string) => (prop === '__table' ? name : { c: prop }) });
const tname = (t: unknown) => (t as { __table: string }).__table;

const b64 = (s: string) => Buffer.from(s).toString('base64url');
function signed(claims: Row) {
  const iat = Math.floor(Date.now() / 1000);
  const body = `pm_run_${b64(JSON.stringify({ v: 1, ...claims, iat, exp: iat + 600 }))}`;
  return `${body}.${createHmac('sha256', SECRET).update(body).digest('base64url')}`;
}
const tokenFor = (runId: string, agentId: string, companyId: string) =>
  signed({ runId, agentId, companyId });
const TOKEN_A = () => tokenFor('run-a', 'agent-a1', 'company-a');
const TOKEN_B = () => tokenFor('run-d', 'agent-b1', 'company-b');

const fakeDb = {
  query: new Proxy({}, {
    get: (_t, name: string) => ({
      findFirst: async ({ where }: { where?: Cond } = {}) => {
        const row = (store[name] ?? []).find((r) => match(r, where));
        return row ? structuredClone(row) : undefined;
      },
    }),
  }),
  insert: (t: unknown) => ({
    values: (vals: Row) => {
      const row = { id: `row-${++seq}`, createdAt: new Date(0), ...vals };
      (store[tname(t)] ??= []).push(row);
      return { returning: async () => [structuredClone(row)] };
    },
  }),
};

function seed() {
  seq = 0;
  const agent = (id: string, companyId: string) => ({
    id, companyId, name: id, status: 'active', runtimeConfig: {},
  });
  store.agents = [
    agent('agent-a1', 'company-a'),
    agent('agent-a2', 'company-a'),
    agent('agent-b1', 'company-b'),
  ];
  store.heartbeatRuns = [
    { id: 'run-a', agentId: 'agent-a1', companyId: 'company-a', status: 'running' },
    { id: 'run-d', agentId: 'agent-b1', companyId: 'company-b', status: 'running' },
  ];
  store.issues = [
    { id: 'iss-a', companyId: 'company-a', identifier: 'ISS-A', title: 'A', status: 'todo' },
    { id: 'iss-b', companyId: 'company-b', identifier: 'ISS-B', title: 'B', status: 'todo' },
  ];
  store.activityLog = [];
}
const snapshot = () => JSON.stringify(store);

const QUESTION = 'Ship the confirmation fix?';
const CONTEXT = 'Issue 115: the interactions route was missing.';
const BODY = { type: 'request_confirmation', question: QUESTION, context: CONTEXT };

type Handler = (req: NextRequest, ctx: { params: Promise<{ issueId: string }> }) => Promise<Response>;
let POST: Handler;
const realFetch = globalThis.fetch;

function installFetch() {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const raw = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const url = new URL(raw);
    const matchPath = url.pathname.match(/^\/api\/issues\/([^/]+)\/interactions$/);
    if (!matchPath || (init?.method ?? 'GET').toUpperCase() !== 'POST') {
      return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    }
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? init.body : undefined;
    const req = new NextRequest(url, { method: 'POST', headers, body });
    return POST(req, { params: Promise.resolve({ issueId: decodeURIComponent(matchPath[1]) }) });
  }) as typeof fetch;
}

describe('#115 POST /api/issues/:id/interactions', () => {
  before(async () => {
    const Module = require('module');
    const originalRequire = Module.prototype.require;
    Module.prototype.require = function (id: string) {
      if (id === '@tourbillon/db') {
        return {
          db: fakeDb,
          agents: table('agents'),
          issues: table('issues'),
          activityLog: table('activityLog'),
          heartbeatRuns: table('heartbeatRuns'),
        };
      }
      if (id === 'drizzle-orm') {
        return {
          eq: (col: { c: string }, val: unknown) => ({ op: 'eq', c: col.c, val }),
          and: (...xs: Cond[]) => ({ op: 'and', xs }),
        };
      }
      if (id === '@/lib/agent-api-trace' || id.endsWith('/lib/agent-api-trace')) {
        return { logAgentApiRequest: () => {}, logAgentApiResponse: () => {}, summarizeBody: () => undefined };
      }
      return originalRequire.apply(this, arguments as unknown as [string]);
    };
    POST = (await import('../../app/api/issues/[issueId]/interactions/route')).POST as Handler;
    env.INTERNAL_API_URL = 'http://internal.test:3002';
    installFetch();
  });

  after(() => {
    globalThis.fetch = realFetch;
    delete env.INTERNAL_API_URL;
  });

  beforeEach(() => {
    env.TOURBILLON_AGENT_TOKEN_SECRET = SECRET;
    seed();
  });

  const call = (issueId: string, token: string | null) => {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (token !== null) headers.authorization = `Bearer ${token}`;
    return POST(
      new NextRequest(`http://internal.test:3002/api/issues/${issueId}/interactions`, {
        method: 'POST',
        headers,
        body: JSON.stringify(BODY),
      }),
      { params: Promise.resolve({ issueId }) },
    );
  };

  it('succeeds with a valid agent token in the right company', async () => {
    const res = await call('iss-a', TOKEN_A());
    assert.equal(res.status, 201);
    const body = (await res.json()) as Row;
    assert.equal(body.issueId, 'iss-a');
    assert.equal(body.companyId, 'company-a');
    assert.equal(body.type, 'request_confirmation');
    assert.equal(body.question, QUESTION);
    assert.equal(body.context, CONTEXT);
    assert.equal(body.status, 'pending');
    assert.equal(body.requestedByAgentId, 'agent-a1');
    assert.equal(store.activityLog.length, 1);
    const row = store.activityLog[0];
    assert.equal(row.companyId, 'company-a');
    assert.equal(row.entityType, 'issue');
    assert.equal(row.entityId, 'iss-a');
    assert.equal(row.actorId, 'agent-a1');
    assert.equal(row.action, 'issue.confirmation_requested');
    const details = row.details as Row;
    assert.equal(details.question, QUESTION);
    assert.equal(details.runId, 'run-a');
    assert.equal(details.status, 'pending');

    // The other company's own issue is the same success, not a special case for company-a.
    const other = await call('iss-b', TOKEN_B());
    assert.equal(other.status, 201);
    assert.equal(((await other.json()) as Row).companyId, 'company-b');
    assert.equal(store.activityLog.filter((r) => r.companyId === 'company-b').length, 1);
  });

  it("the requestConfirmation tool's POST reaches that route and returns the interaction", async () => {
    const tool = ASSIGNABLE_TOOLS.requestConfirmation as unknown as {
      execute: (
        input: { issueId: string; question: string; context: string },
        opts: { requestContext: { get: (key: string) => unknown } },
      ) => Promise<Row>;
    };
    const ctx = {
      apiKey: TOKEN_A(),
      runId: 'run-a',
      agentId: 'agent-a1',
      companyId: 'company-a',
    };
    const out = await tool.execute(
      { issueId: 'iss-a', question: QUESTION, context: CONTEXT },
      { requestContext: { get: (key) => ctx[key as keyof typeof ctx] } },
    );
    assert.equal(out.error, undefined);
    assert.equal(out.issueId, 'iss-a');
    assert.equal(out.companyId, 'company-a');
    assert.equal(out.question, QUESTION);
    assert.equal(out.status, 'pending');
    assert.equal(store.activityLog.length, 1);
    assert.equal(store.activityLog[0].companyId, 'company-a');
  });

  it('a body agentId of another agent does not become the written actor', async () => {
    const before = store.activityLog.length;
    const res = await POST(
      new NextRequest('http://internal.test:3002/api/issues/iss-a/interactions', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${TOKEN_A()}`,
        },
        body: JSON.stringify({ ...BODY, agentId: 'agent-a2' }),
      }),
      { params: Promise.resolve({ issueId: 'iss-a' }) },
    );
    assert.equal(res.status, 201);
    const json = (await res.json()) as Row;
    assert.equal(json.requestedByAgentId, 'agent-a1');
    const written = store.activityLog.slice(before);
    assert.equal(written.length, 1);
    assert.equal(written[0].actorId, 'agent-a1');
  });

  it('is denied without a token, and writes nothing', async () => {
    const before = snapshot();
    const res = await call('iss-a', null);
    assert.equal(res.status, 401);
    assert.equal(((await res.json()) as Row).error, 'Unauthorized');
    assert.equal(snapshot(), before);

    const forged = await call('iss-a', 'not-a-token');
    assert.equal(forged.status, 401);
    assert.equal(snapshot(), before);
  });

  it('is denied with a foreign company, and writes nothing', async () => {
    const before = snapshot();
    // Company B's valid token against company A's issue.
    const res = await call('iss-a', TOKEN_B());
    assert.equal(res.status, 403);
    const body = (await res.json()) as Row;
    assert.equal(body.error, 'Forbidden');
    assert.equal(JSON.stringify(body).includes(QUESTION), false);
    assert.equal(snapshot(), before);
  });

  it('is denied for an issue in another company, and writes nothing', async () => {
    const before = snapshot();
    // Company A's valid token against an issue that belongs to company B.
    const res = await call('iss-b', TOKEN_A());
    assert.equal(res.status, 403);
    const body = (await res.json()) as Row;
    assert.equal(body.error, 'Forbidden');
    assert.equal(JSON.stringify(body).includes(QUESTION), false);
    assert.equal(snapshot(), before);
    assert.equal(store.issues.find((i) => i.id === 'iss-b')?.companyId, 'company-b');
  });
});
