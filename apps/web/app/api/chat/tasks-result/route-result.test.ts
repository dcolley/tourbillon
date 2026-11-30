/**
 * TB-384-FIX2 partial E: the "Show full result" read path. GET /api/chat/[agentId]/tasks/[taskId]
 * must read through the scoped getChatTask (agent's own companyId + agentId), so a forged taskId
 * can never surface another agent's (or another company's) task — same contract as getMyTasks —
 * and returns the stored, capped, already-redacted result text.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';

type Handler = (
  req: NextRequest,
  ctx: { params: Promise<{ agentId: string; taskId: string }> },
) => Promise<Response>;

const AGENT = { id: 'agent-a', urlKey: 'alice', name: 'Alice', companyId: 'company-a' };
const OTHER_AGENT = { id: 'agent-b', urlKey: 'bob', name: 'Bob', companyId: 'company-a' };

class ChatAgentError extends Error {
  constructor(message: string, readonly status = 404) {
    super(message);
  }
}

interface TaskRow {
  id: string;
  companyId: string;
  agentId: string;
  title: string;
  status: string;
  result: string | null;
  createdAt: string;
  updatedAt: string;
}

const TABLE: TaskRow[] = [
  {
    id: 'task-own',
    companyId: 'company-a',
    agentId: 'agent-a',
    title: 'Ship the runbook',
    status: 'done',
    result: 'FULL STORED RESULT sk-tes-SECRET [redacted] tail',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  },
  {
    id: 'task-other-agent',
    companyId: 'company-a',
    agentId: 'agent-b',
    title: "Another agent's task",
    status: 'done',
    result: 'PRIVATE TO BOB',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  },
  {
    id: 'task-other-company',
    companyId: 'company-z',
    agentId: 'agent-a',
    title: 'Foreign company task',
    status: 'done',
    result: 'PRIVATE TO Z',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-02T00:00:00.000Z',
  },
];

let scopeCalls: Array<{ scope: unknown; ref: unknown }> = [];
let GET: Handler;

before(async () => {
  scopeCalls = [];
  const Module = require('module');
  const originalRequire = Module.prototype.require;
  Module.prototype.require = function (id: string) {
    if (id === '@/lib/chat' || id.endsWith('/lib/chat') || id.endsWith('/lib/chat/index')) {
      return {
        ChatAgentError,
        resolveChatAgent: async (key: string) => {
          if (key === AGENT.id || key === AGENT.urlKey) return AGENT;
          throw new ChatAgentError('Agent not found', 404);
        },
      };
    }
    if (id === '@/lib/chat/route-helpers' || id.endsWith('/lib/chat/route-helpers')) {
      return {
        chatErrorResponse: (err: unknown) => {
          const status = err instanceof ChatAgentError ? err.status : 500;
          const code = err instanceof ChatAgentError ? err.message.toLowerCase().replace(/\s+/g, '_') : 'internal_error';
          return Response.json({ error: { code, message: 'nope' } }, { status });
        },
      };
    }
    if (id === '@tourbillon/db') {
      return {
        getChatTask: async (scope: { companyId?: string; agentId?: string }, ref: { id?: string }) => {
          scopeCalls.push({ scope, ref });
          const row = TABLE.find(
            (t) =>
              t.id === ref.id &&
              t.companyId === scope.companyId &&
              t.agentId === scope.agentId,
          );
          return row ? { ...row } : undefined;
        },
      };
    }
    return originalRequire.apply(this, arguments as unknown as [string]);
  };
  GET = (await import('../[agentId]/tasks/[taskId]/route')).GET as unknown as Handler;
  Module.prototype.require = originalRequire;
});

after(() => {
  const Module = require('module');
  // The hook is restored inside before(); nothing to do unless it leaked.
  void Module;
});

function get(agentId: string, taskId: string) {
  scopeCalls.length = 0;
  return GET(
    new NextRequest(`http://localhost/api/chat/${agentId}/tasks/${taskId}`, { method: 'GET' }),
    { params: Promise.resolve({ agentId, taskId }) },
  );
}

describe('TB-384-FIX2 partial E: scoped task-result read route', () => {
  it('returns the stored capped result for the agent-scoped task through getChatTask scope', async () => {
    const res = await get('alice', 'task-own');
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.id, 'task-own');
    assert.equal(body.result, 'FULL STORED RESULT sk-tes-SECRET [redacted] tail');
    // The DB read MUST be scoped by the resolved agent — never by caller-supplied fields.
    assert.equal(scopeCalls.length, 1);
    assert.deepEqual(scopeCalls[0]!.scope, { companyId: 'company-a', agentId: 'agent-a' });
    assert.deepEqual(scopeCalls[0]!.ref, { id: 'task-own' });
  });

  it('a same-company task of ANOTHER agent answers task_not_found (no leak, no oracle)', async () => {
    const res = await get('alice', 'task-other-agent');
    assert.equal(res.status, 404);
    const body = (await res.json()) as { error?: { code?: string } };
    assert.equal(body.error?.code, 'task_not_found');
    assert.equal(JSON.stringify(body).includes('PRIVATE TO BOB'), false);
  });

  it('a foreign-company task answers task_not_found', async () => {
    const res = await get('alice', 'task-other-company');
    assert.equal(res.status, 404);
    const body = (await res.json()) as { error?: { code?: string } };
    assert.equal(body.error?.code, 'task_not_found');
    assert.equal(JSON.stringify(body).includes('PRIVATE TO Z'), false);
  });

  it('an unknown agent key is refused before any DB read', async () => {
    const res = await get('mallory', 'task-own');
    assert.equal(res.status, 404);
    assert.equal(scopeCalls.length, 0);
  });
});
