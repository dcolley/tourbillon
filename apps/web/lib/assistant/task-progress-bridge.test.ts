/**
 * CONCIERGE-QUEUE-SIGNAL bridge wiring tests (soft-pack S1, softs S10–S16): the
 * deliver policy (session lookup, idle-thread retarget, busy-skip, signal lands on the created
 * session), the subscriber loop (startTaskProgressSignalBridge: channel/type filtering,
 * single-consumer claim wiring, error swallowing, per-process idempotence), the db-backed
 * getAgent company join (S10) with column-pinned `eq` assertions (S13), the paused-agent
 * status mapping (S14), the DEFAULT (un-injected) getAgent path pinning that the module `db`
 * EXPORT is queried — the B1 namespace regression (S15), the loud injected-db-without-tables
 * failure (S16), the loud falsy-loaded-db guard (S19c), and the fail-open redis claim (S11)
 * — all against fakes, no real redis/db/chat imports — plus the S17 compile-time pins on the
 * real `@tourbillon/db` export shapes and the S19b pins on the chat call-site Pick seam
 * (type-level only; enforced by `tsc --noEmit`, see the S17/S19b sections at the bottom).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import type { Agent } from '@tourbillon/db';
import {
  buildTaskProgressBridgeDeps,
  createDeliver,
  getAgent,
  getTaskOriginFromDb,
  loadRealDbModule,
  redisClaimClient,
  sliceRealDbModule,
  startTaskProgressSignalBridge,
  taskProgressOriginScope,
  TaskProgressBridgeStopError,
  __resetTaskProgressSignalBridgeForTests,
  TASK_PROGRESS_CLAIM_TTL_SECONDS,
  type BridgeSubscriber,
  type ChatAgentSeam,
  type DeliverDeps,
  type PersistSignalAgent,
  type DeliverSession,
  type RedisClaimCommands,
  type TaskProgressDbQuery,
  type TaskProgressDbModule,
  type TaskProgressDbTables,
  type TaskProgressOrm,
  type RealDbModuleSlice,
} from './task-progress-bridge';
import {
  handleTaskProgressEvent,
  taskProgressClaimKey,
  type TaskProgressAgentRecord,
  type TaskProgressEvent,
} from './task-progress-signals';
import type { TaskProgressSignalPayload } from '@tourbillon/mastra/concierge-signal';

const AGENT: TaskProgressAgentRecord = {
  id: 'agent-1',
  companyId: 'company-1',
  status: 'active',
  companyStatus: 'active',
};

const PAYLOAD: TaskProgressSignalPayload = {
  tagName: 'task-progress',
  attributes: { taskId: 'task-1', runId: 'run-1', stage: 'started', status: 'running' },
  contents: 'Background task started: "Ship the runbook". Progress updates will follow.',
};

function progressEvent(over: Partial<TaskProgressEvent> = {}): TaskProgressEvent {
  return {
    companyId: 'company-1',
    agentId: 'agent-1',
    chatTaskId: 'task-1',
    runId: 'run-1',
    stage: 'started',
    status: 'running',
    title: 'Ship the runbook',
    ...over,
  };
}

// ─── createDeliver: the session policy (S1) ─────────────────────────────────────────────

class FakeThread {
  switched: string[] = [];
  constructor(private id: string | null) {}
  getId(): string | null {
    return this.id;
  }
  async switch({ threadId }: { threadId: string }): Promise<void> {
    this.switched.push(threadId);
    this.id = threadId;
  }
}

class FakeSession implements DeliverSession {
  thread: FakeThread;
  signals: Array<{ type: string; tagName?: string; contents: string; id?: string }> = [];
  runId: string | null = null;
  constructor(threadId: string | null) {
    this.thread = new FakeThread(threadId);
  }
  getCurrentRunId(): string | null {
    return this.runId;
  }
  queueSignal(signal: { type: 'reactive'; tagName?: string; contents: string; id?: string }): Promise<void> {
    this.signals.push(signal as never);
    return Promise.resolve();
  }
}

function deliverHarness(opts: { existing?: FakeSession | null; chatAgent?: PersistSignalAgent | null; requestContextFor?: (agent: TaskProgressAgentRecord, threadId: string) => Promise<unknown> | unknown } = {}) {
  const created: Array<{ resourceId: string; scope: string; threadId: string }> = [];
  const createdSessions: FakeSession[] = [];
  const lookups: Array<{ resourceId: string; scope: string }> = [];
  const deps: DeliverDeps = {
    resourceId: (agent) => `res:${agent.companyId}`,
    getOrCreateChatController: async () => ({
      getSessionByResource: async (resourceId, scope) => {
        lookups.push({ resourceId, scope });
        return opts.existing ?? null;
      },
    }),
    getChatSession: async (_controller, _agent, o) => {
      created.push(o);
      const session = new FakeSession(o.threadId);
      createdSessions.push(session);
      return session;
    },
    getChatAgent: opts.chatAgent === undefined ? undefined : (() => { const ca = opts.chatAgent as PersistSignalAgent | null; return async () => ca; })(),
    requestContextFor: opts.requestContextFor,
  };
  return { deliver: createDeliver(deps), created, createdSessions, lookups };
}

function persistAgent(action: string): PersistSignalAgent & { calls: unknown[] } {
  const calls: unknown[] = [];
  return {
    calls,
    sendSignal(signal: unknown, target: unknown) {
      calls.push({ signal, target });
      return { signal: { id: 'sig-1' }, accepted: Promise.resolve({ action }) };
    },
  };
}

// TB-363 MUST-6: a refused persist/wake is a FAILURE (claim must be releasable), never true.
test('deliver (MUST-6): accepted.action blocked -> deliver false (refusal, caller releases claim)', async () => {
  const blocked = deliverHarness({ existing: null, chatAgent: persistAgent('blocked') });
  assert.equal(await blocked.deliver(AGENT, 'thread-42', PAYLOAD, false), false, 'blocked persist is a refusal');
});

test('deliver (MUST-6): accepted.action discard -> deliver false (refusal, caller releases claim)', async () => {
  const discarded = deliverHarness({ existing: null, chatAgent: persistAgent('discard') });
  assert.equal(await discarded.deliver(AGENT, 'thread-42', PAYLOAD, false), false, 'discard persist is a refusal');
});

test('deliver (MUST-6): accepted.action persist -> deliver true (the notice landed)', async () => {
  const ok = deliverHarness({ existing: null, chatAgent: persistAgent('persist') });
  assert.equal(await ok.deliver(AGENT, 'thread-42', PAYLOAD, false), true, 'a real persist is a success');
});

test('deliver (MUST-7): transient go-between rides the session wake queue with transient:true', async () => {
  const transientPayload = { ...PAYLOAD, transient: true };
  const existing = new FakeSession('thread-42');
  const h = deliverHarness({ existing });
  assert.equal(await h.deliver(AGENT, 'thread-42', transientPayload, true), true, 'the go-between turn was queued');
  assert.equal(existing.signals.length, 1, 'queued on the shared same-thread session');
  assert.equal((existing.signals[0] as Record<string, unknown>).transient, true, 'the queued signal is transient (no stored row)');
  const plain = new FakeSession('thread-42');
  const h2 = deliverHarness({ existing: plain });
  assert.equal(await h2.deliver(AGENT, 'thread-42', PAYLOAD, true), true);
  assert.ok(!('transient' in plain.signals[0]!) || (plain.signals[0] as Record<string, unknown>).transient !== true, 'normal wakes keep storing their row');
});

test('deliver: no session on the resource → origin-bound session created and queued (H3)', async () => {
  const h = deliverHarness({ existing: null });
  assert.equal(await h.deliver(AGENT, 'thread-42', PAYLOAD), true);
  assert.deepEqual(h.lookups, [{ resourceId: 'res:company-1', scope: 'agui:agent-1' }]);
  // TN-ORIGIN/H3: session creation targets the ORIGIN thread under the origin-bound scope.
  assert.deepEqual(h.created, [
    { resourceId: 'res:company-1', scope: 'agui:agent-1::origin:thread-42', threadId: 'thread-42' },
  ]);
  // S12: the signal must provably reach the FRESHLY CREATED session, not just be "queued".
  assert.equal(h.createdSessions.length, 1, 'exactly one session created');
  const session = h.createdSessions[0]!;
  assert.equal(session.signals.length, 1, 'the typed signal reached the created session');
  const signal = session.signals[0] as Record<string, unknown>;
  assert.equal(signal.type, 'reactive');
  assert.equal(signal.tagName, 'task-progress');
  assert.equal(signal.contents, PAYLOAD.contents);
  assert.deepEqual(signal.attributes, PAYLOAD.attributes);
  assert.equal(typeof signal.id, 'string', 'queueConciergeSignal assigns a cancel-able id');
  assert.equal(session.thread.getId(), 'thread-42', 'the created session is bound to the ORIGIN thread');
});

test('deliver: session already on the origin thread → queued in place (no create, no switch)', async () => {
  const existing = new FakeSession('thread-42');
  const h = deliverHarness({ existing });
  assert.equal(await h.deliver(AGENT, 'thread-42', PAYLOAD), true);
  assert.deepEqual(h.created, []);
  assert.deepEqual(existing.thread.switched, []);
  assert.equal(existing.signals.length, 1);
  assert.equal((existing.signals[0] as { type: string }).type, 'reactive');
  assert.equal(existing.signals[0]!.tagName, 'task-progress');
});

test('deliver: idle session parked on another thread → origin-bound session, user thread NEVER switched (H3 no-pin-mutation)', async () => {
  const existing = new FakeSession('thread-OLD');
  const h = deliverHarness({ existing });
  assert.equal(await h.deliver(AGENT, 'thread-42', PAYLOAD), true);
  assert.deepEqual(existing.thread.switched, [], 'the user session thread is never switched (no retarget)');
  assert.deepEqual(h.created, [
    { resourceId: 'res:company-1', scope: 'agui:agent-1::origin:thread-42', threadId: 'thread-42' },
  ], 'delivery uses the origin-bound distinct session');
  assert.equal(existing.signals.length, 0, 'nothing queued on the unrelated user session');
  assert.equal(h.createdSessions[0]!.signals.length, 1, 'the notice reached the origin-bound session');
});

test('deliver: session BUSY on another thread → delivered to origin anyway, never dropped, never hijacked (H3 / C-BUSY-OTHER-DROP)', async () => {
  const existing = new FakeSession('thread-OLD');
  existing.runId = 'run-live';
  const h = deliverHarness({ existing });
  // v2 §1.3/§14.3 R3: a busy UNRELATED thread is no reason to skip the origin notice.
  assert.equal(await h.deliver(AGENT, 'thread-42', PAYLOAD), true);
  assert.deepEqual(existing.thread.switched, [], "a live run's thread must not be switched");
  assert.equal(existing.signals.length, 0, 'nothing queued behind the unrelated live run');
  assert.deepEqual(h.created, [
    { resourceId: 'res:company-1', scope: 'agui:agent-1::origin:thread-42', threadId: 'thread-42' },
  ]);
  assert.equal(h.createdSessions[0]!.signals.length, 1, 'origin notice delivered despite the busy user session');
});

test('deliver: busy ORIGIN session still queues (queueSignal owns origin serialization)', async () => {
  // Origin == user session thread and that run is live: the notice shares the ORIGIN queue.
  const existing = new FakeSession('thread-42');
  existing.runId = 'run-live-on-origin';
  const h = deliverHarness({ existing });
  assert.equal(await h.deliver(AGENT, 'thread-42', PAYLOAD), true);
  assert.deepEqual(h.created, [], 'same-thread fast path shares the live session queue');
  assert.equal(existing.signals.length, 1);
});

// AC6 guard (TB-384 Partial A port, Test seed Q1): the persist-only path (wake=false)
// runs no turn and needs no context. Seeded harness(null) == this head's chatAgent:null
// (no getChatAgent -> the persist path refuses, TB-363 MUST-4); h.origin (queued signals)
// maps to createdSessions signals + created sessions here.
test('AC6 guard (Q1): the persist-only path (wake=false) runs no turn and needs no context', async () => {
  const contextCalls: Array<[string, string]> = [];
  const h = deliverHarness({
    chatAgent: null,
    requestContextFor: async (a, t) => {
      contextCalls.push([a.id, t]);
      return {};
    },
  });
  // No getChatAgent in this harness -> the persist path refuses (TB-363 MUST-4); what matters
  // here is that no session queueSignal (= no turn) happens on wake=false.
  assert.equal(await h.deliver(AGENT, 'thread-origin', PAYLOAD, false), false);
  assert.equal(h.createdSessions.reduce((n, s) => n + s.signals.length, 0), 0, 'no queueSignal on wake=false');
  assert.equal(h.created.length, 0, 'no origin session created');
  assert.equal(h.lookups.length, 0, 'the persist path never consults the session controller');
  assert.deepEqual(contextCalls, [], 'wake=false builds no createChatRequestContext/taskWakeRequestContext');
});

// ─── buildTaskProgressBridgeDeps: the claim wiring (S2) ──────────────────────────────────

test('deps: claimEvent uses the stable claim key with the bridge TTL', async () => {
  const seen: Array<{ key: string; ttl: number }> = [];
  const deps = buildTaskProgressBridgeDeps({
    claimClient: {
      claim: async (key, ttl) => {
        seen.push({ key, ttl });
        return true;
      },
    },
  });
  assert.equal(await deps.claimEvent(progressEvent()), true);
  assert.deepEqual(seen, [
    { key: 'concierge-signal:seen:company-1:task-1:run-1:started', ttl: TASK_PROGRESS_CLAIM_TTL_SECONDS },
  ]);
});

test('deps: two replicas over ONE claim client — only the first gets deliver', async () => {
  const store = new Set<string>();
  const sharedClaim = { claim: async (key: string) => (store.has(key) ? false : (store.add(key), true)) };
  const replicaA = buildTaskProgressBridgeDeps({
    claimClient: sharedClaim,
    getAgent: async () => AGENT,
    getTaskOrigin: async () => ({ threadId: 'thread-42' }),
    deliver: async () => true,
    // TB-363 FIX2: claim-semantics cell — inject notify so the real (unrefed, lazy-socket)
    // publisher can never gate the await when a bare tsx --test loop has no other handles.
    notify: async () => {},
    log: { warn: () => {} },
  });
  const replicaB = buildTaskProgressBridgeDeps({
    claimClient: sharedClaim,
    getAgent: async () => AGENT,
    getTaskOrigin: async () => ({ threadId: 'thread-42' }),
    deliver: async () => true,
    notify: async () => {},
    log: { warn: () => {} },
  });
  assert.equal(await handleTaskProgressEvent(replicaA, progressEvent()), 'queued');
  assert.equal(await handleTaskProgressEvent(replicaB, progressEvent()), 'skipped:duplicate');
});

// ─── startTaskProgressSignalBridge: the subscriber loop (S1) ─────────────────────────────

class FakeSubscriber implements BridgeSubscriber {
  patterns: string[] = [];
  subscribeErrors = 0;
  offCalls = 0;
  punsubscribeCalls = 0;
  quitCalls = 0;
  disconnectCalls = 0;
  /** When set, psubscribe awaits this gate before ACKing (stop-before-ACK cells). */
  subscribeGate: Promise<void> | null = null;
  failSubscribe: Error | null = null;
  private listener?: (pattern: string, channel: string, message: string) => void;
  on(_event: 'pmessage', listener: (pattern: string, channel: string, message: string) => void): void {
    this.listener = listener;
  }
  off(_event: 'pmessage', listener: (pattern: string, channel: string, message: string) => void): void {
    this.offCalls += 1;
    if (this.listener === listener) this.listener = undefined;
  }
  async psubscribe(pattern: string): Promise<void> {
    this.patterns.push(pattern);
    if (this.failSubscribe) throw this.failSubscribe;
    if (this.subscribeGate) await this.subscribeGate;
  }
  async punsubscribe(): Promise<void> {
    this.punsubscribeCalls += 1;
  }
  async quit(): Promise<void> {
    this.quitCalls += 1;
  }
  disconnect(): void {
    this.disconnectCalls += 1;
  }
  emit(channel: string, message: string): void {
    this.listener?.('sse:*', channel, message);
  }
}

const idleDeliver = async (
  _agent: TaskProgressAgentRecord,
  _threadId: string,
  _payload: TaskProgressSignalPayload,
): Promise<boolean> => true;

function bridgeOptions(
  sub: FakeSubscriber,
  opts: {
    deliver?: (
      agent: TaskProgressAgentRecord,
      threadId: string,
      payload: TaskProgressSignalPayload,
    ) => Promise<boolean>;
  } = {},
) {
  return {
    createSubscriber: () => sub,
    claimClient: { claim: async () => true },
    getAgent: async () => AGENT,
    getTaskOrigin: async () => ({ threadId: 'thread-42' }),
    deliver: opts.deliver ?? idleDeliver,
    // Every cell here asserts claim/queue/drain semantics, never the SSE broadcast. Inject a
    // no-op notify so the DEFAULT publisher (real ioredis) never opens a socket against the
    // CI Redis port, where its queued command would hang the awaited landed path forever.
    notify: async () => {},
    log: { warn: () => {} },
  };
}

async function flush(rounds = 4): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise((r) => setImmediate(r));
}

test('bridge: subscribes sse:* and routes only valid chat_task_progress events on sse: channels', async () => {
  await __resetTaskProgressSignalBridgeForTests();
  const sub = new FakeSubscriber();
  const routed: Array<{ threadId: string; contents: string }> = [];
  startTaskProgressSignalBridge(
    bridgeOptions(sub, {
      deliver: async (_a, threadId, payload) => {
        routed.push({ threadId, contents: payload.contents });
        return true;
      },
    }),
  );
  assert.deepEqual(sub.patterns, ['sse:*']);

  // Ignored: non-sse channel, garbage, foreign SSE type.
  sub.emit('sse-not-this', JSON.stringify({ type: 'chat_task_progress', ...progressEvent() }));
  sub.emit('sse:company-1', 'not json');
  sub.emit('sse:company-1', JSON.stringify({ type: 'issue_updated', ...progressEvent() }));
  await flush();
  assert.equal(routed.length, 0, 'only chat_task_progress on sse:* channels may route');

  sub.emit('sse:company-1', JSON.stringify({ type: 'chat_task_progress', ...progressEvent() }));
  await flush();
  assert.equal(routed.length, 1);
  assert.equal(routed[0]!.threadId, 'thread-42');
  assert.match(routed[0]!.contents, /^Background task started: "Ship the runbook"\./);
});

test('bridge: a rejected deliver is swallowed with a warn — the subscriber loop never throws', async () => {
  await __resetTaskProgressSignalBridgeForTests();
  const sub = new FakeSubscriber();
  const warn = console.warn;
  const logged: unknown[] = [];
  console.warn = (...args: unknown[]) => {
    logged.push(args);
  };
  try {
    startTaskProgressSignalBridge(
      bridgeOptions(sub, {
        deliver: async () => {
          throw new Error('controller exploded');
        },
      }),
    );
    sub.emit('sse:company-1', JSON.stringify({ type: 'chat_task_progress', ...progressEvent() }));
    await flush();
    assert.match(JSON.stringify(logged), /controller exploded/);
  } finally {
    console.warn = warn;
  }
});

// ─── getAgent: the REAL db-backed company join (softs S10, S13, S14) ─────────────────────
//
// The pure core already skips inactive tenants, but until now the db-backed `getAgent` was
// never exercised: hard-coding `companyStatus: 'active'` in its mapper kept every test green.
// These inject a fake db query + orm — and, since S13, DISTINCT fake table objects — so the
// join, the company lookup BY THE AGENT'S companyId, WHICH column each `eq` constrains, and
// the status/companyStatus mappings themselves are all load-bearing.

function fakeOrm(): { orm: TaskProgressOrm; where: unknown[] } {
  const where: unknown[] = [];
  return {
    orm: {
      eq: (column, value) => {
        const marker = { column, value };
        where.push(marker);
        return marker;
      },
    },
    where,
  };
}

function fakeDb(opts: {
  agent?: { id: string; companyId: string; status: string; runtimeConfig?: unknown };
  company?: { status: string };
}): { query: TaskProgressDbQuery; agentLookups: unknown[]; companyLookups: unknown[] } {
  const agentLookups: unknown[] = [];
  const companyLookups: unknown[] = [];
  return {
    agentLookups,
    companyLookups,
    query: {
      agents: {
        findFirst: async (args) => {
          agentLookups.push(args);
          return opts.agent;
        },
      },
      companies: {
        findFirst: async (args) => {
          companyLookups.push(args);
          return opts.company;
        },
      },
    },
  };
}

/**
 * S13: two table objects that CANNOT be confused for each other. With these injected, a
 * swapped join — `eq(agents.id, row.companyId)` instead of `eq(companies.id, row.companyId)`
 * — lands the wrong sentinel in the recorded `where` and the assertion below fails. (The old
 * injected path substituted `{}` for both tables, so every column read back as `undefined`
 * and such a swap was invisible.)
 */
function fakeTables(): TaskProgressDbTables {
  return {
    agents: { id: { table: 'agents', column: 'id' } },
    companies: { id: { table: 'companies', column: 'id' } },
  };
}

test('getAgent (db-backed, S10): joins the company row and maps companyStatus through — NOT hard-coded active', async () => {
  const tables = fakeTables();
  const db = fakeDb({
    agent: { id: 'agent-1', companyId: 'company-9', status: 'active' },
    company: { status: 'paused' },
  });
  const orm = fakeOrm();
  const rec = await getAgent('agent-1', { db, orm: orm.orm, tables });
  // companyStatus is the JOINED company row's status. Flip the mapper to
  // `companyStatus: 'active'` and this fails even though the pure core still skips later —
  // the bridge must see the real tenant state, not a stubbed one.
  assert.deepEqual(rec, { id: 'agent-1', companyId: 'company-9', status: 'active', companyStatus: 'paused', runtimeConfig: {} });
  // The company is looked up BY THE AGENT'S companyId (real join), not the requested id.
  assert.equal(db.agentLookups.length, 1, 'one agent lookup');
  assert.equal(db.companyLookups.length, 1, 'one company lookup (the join)');
  // S13: the injected DISTINCT table sentinels pin WHICH column each `eq` constrains —
  // `eq(agents.id, row.companyId)` for the join would put the agents sentinel here and fail.
  assert.deepEqual(orm.where, [
    { column: { table: 'agents', column: 'id' }, value: 'agent-1' }, // eq(agents.id, agentId)
    { column: { table: 'companies', column: 'id' }, value: 'company-9' }, // eq(companies.id, row.companyId)
  ]);
});

test('getAgent (db-backed, S10): missing agent row → null, company join never runs', async () => {
  const db = fakeDb({ company: { status: 'active' } });
  const orm = fakeOrm();
  assert.equal(await getAgent('ghost', { db, orm: orm.orm, tables: fakeTables() }), null);
  assert.deepEqual(db.companyLookups, [], 'no company join for a missing agent');
});

test('getAgent (db-backed, S10): missing company row → null (no tenant to deliver into)', async () => {
  const db = fakeDb({ agent: { id: 'agent-1', companyId: 'company-9', status: 'active' } });
  const orm = fakeOrm();
  assert.equal(await getAgent('agent-1', { db, orm: orm.orm, tables: fakeTables() }), null);
  assert.equal(db.companyLookups.length, 1, 'the company was looked up before deciding');
});

test('getAgent (db-backed): passes through agents.runtime_config for H3 origin-bound delivery', async () => {
  // Production agents.runtime_config is NOT NULL with a DB default (see packages/db
  // schema/agents.ts). getAgent used to return only id/companyId/status/companyStatus,
  // so origin-bound getChatSession / skill-loader saw runtimeConfig === undefined and
  // threw `Cannot read properties of undefined (reading 'mail')`.
  const runtimeConfig = { mail: { enabled: false }, heartbeat: { enabled: false } };
  const db = fakeDb({
    agent: { id: 'agent-1', companyId: 'company-1', status: 'active', runtimeConfig },
    company: { status: 'active' },
  });
  const rec = await getAgent('agent-1', { db, orm: fakeOrm().orm, tables: fakeTables() });
  assert.deepEqual(rec?.runtimeConfig, runtimeConfig);
});

test('getAgent (db-backed, S14): a PAUSED agent maps status through row.status — NOT hard-coded active', async () => {
  // The mapper's `status: row.status` was uncovered: hard-coding `status: 'active'` kept every
  // prior test green (the pure core had its own inactive skip, so the wrong record never
  // surfaced). A paused agent row must come back paused from getAgent itself.
  const db = fakeDb({
    agent: { id: 'agent-1', companyId: 'company-1', status: 'paused' },
    company: { status: 'active' },
  });
  const orm = fakeOrm();
  const rec = await getAgent('agent-1', { db, orm: orm.orm, tables: fakeTables() });
  assert.deepEqual(rec, { id: 'agent-1', companyId: 'company-1', status: 'paused', companyStatus: 'active', runtimeConfig: {} });
  // End-to-end through the bridge: the paused agent is skipped before deliver, so the wrong
  // mapping can't hide behind the pure core's skip either way.
  let delivered = 0;
  const deps = buildTaskProgressBridgeDeps({
    claimClient: { claim: async () => true },
    getAgent: (agentId) => getAgent(agentId, { db, orm: orm.orm, tables: fakeTables() }),
    getTaskOrigin: async () => ({ threadId: 'thread-42' }),
    deliver: async () => {
      delivered += 1;
      return true;
    },
    log: { warn: () => {} },
  });
  assert.equal(await handleTaskProgressEvent(deps, progressEvent()), 'skipped:inactive');
  assert.equal(delivered, 0, 'a paused agent must not be woken into an LLM turn');
});

test('getAgent (db-backed, S10): through buildTaskProgressBridgeDeps — a paused tenant never reaches deliver', async () => {
  // Full-bridge proof with the REAL getAgent (default wiring path): only the injected db
  // differs from production. Stubbing companyStatus:'active' here would flip this to 'queued'.
  const db = fakeDb({
    agent: { id: 'agent-1', companyId: 'company-1', status: 'active' },
    company: { status: 'archived' },
  });
  const orm = fakeOrm();
  let delivered = 0;
  const deps = buildTaskProgressBridgeDeps({
    claimClient: { claim: async () => true },
    getAgent: (agentId) => getAgent(agentId, { db, orm: orm.orm, tables: fakeTables() }),
    getTaskOrigin: async () => ({ threadId: 'thread-42' }),
    deliver: async () => {
      delivered += 1;
      return true;
    },
    log: { warn: () => {} },
  });
  assert.equal(await handleTaskProgressEvent(deps, progressEvent()), 'skipped:inactive');
  assert.equal(delivered, 0, 'an archived tenant must not be woken into an LLM turn');
  assert.equal(db.companyLookups.length, 1);
});

// ─── getAgent DEFAULT path: the module `db` export is what gets queried (softs S15) ──────
//
// B1: the lazy-import refactor passed the `@tourbillon/db` MODULE NAMESPACE as `db` — no
// `query` export → every production getAgent threw TypeError before any query, and the bridge
// swallowed it, so CONCIERGE-QUEUE-SIGNAL died silently in prod. The `as` cast hid it from tsc
// and no test covered the un-injected path. These pin, through the `loadDb` seam, that the
// default path queries the module's `db` EXPORT (identity-checked) and joins on the module's
// `agents`/`companies` table exports. Revert `real?.db` to `real` and the first test goes red.

/**
 * A fake `@tourbillon/db` module where `db`, `agents` and `companies` are mutually
 * distinguishable identities: `db` itself has NO `query` property beyond the one the tests
 * record, and the namespace wrapper has none of the table exports — so a mutant that passes
 * the namespace (or drops `.db`) fails on identity/assertion, not by accident.
 */
function fakeDbModule(opts: {
  agent?: { id: string; companyId: string; status: string; runtimeConfig?: unknown };
  company?: { status: string };
  task?: { sourceThreadId: string | null } | null;
  taskError?: Error;
}) {
  const agentLookups: unknown[] = [];
  const companyLookups: unknown[] = [];
  const dbExport = {
    query: {
      agents: {
        findFirst: async (args: unknown) => {
          agentLookups.push(args);
          return opts.agent;
        },
      },
      companies: {
        findFirst: async (args: unknown) => {
          companyLookups.push(args);
          return opts.company;
        },
      },
    },
  };
  const fakeModule: TaskProgressDbModule = {
    db: dbExport,
    agents: { id: { table: 'agents', column: 'id', origin: 'module-export' } },
    companies: { id: { table: 'companies', column: 'id', origin: 'module-export' } },
    // TN-ORIGIN (H2): the module's own scoped getChatTask — identity-trackable fake.
    getChatTask: async (scope, input) => {
      originLookups.push({ scope, input });
      if (opts.taskError) throw opts.taskError;
      return opts.task ?? null;
    },
  };
  const originLookups: Array<{ scope: { companyId: string; agentId: string }; input: { id: string } }> = [];
  let loadCalls = 0;
  return {
    module: fakeModule,
    dbExport,
    agentLookups,
    companyLookups,
    originLookups,
    loadDb: async () => {
      loadCalls += 1;
      return fakeModule;
    },
    get loadCalls() {
      return loadCalls;
    },
  };
}

test('getAgent (default path, S15/B1): queries the module `db` EXPORT — not the module namespace', async () => {
  const mod = fakeDbModule({
    agent: { id: 'agent-1', companyId: 'company-9', status: 'active' },
    company: { status: 'paused' },
  });
  const orm = fakeOrm();
  const rec = await getAgent('agent-1', { orm: orm.orm, loadDb: mod.loadDb });
  assert.equal(mod.loadCalls, 1, 'the seam is the only db loader on the default path');
  // B1 guard: the queries must have run against THE module's `db` export object. If `db` were
  // the module namespace (B1) findFirst would throw before any lookup was recorded; if the
  // lookups came from anywhere else, the recorded `where` markers would not carry the
  // module-export table identities asserted below.
  assert.equal(mod.agentLookups.length, 1, 'the agent lookup ran through module db.query');
  assert.equal(mod.companyLookups.length, 1, 'the company join ran through module db.query');
  // The tables handed to eq are the module's OWN agents/companies exports (identity-checked
  // via the origin sentinel) — pins `real?.agents` / `real?.companies` on the default path.
  assert.deepEqual(orm.where, [
    { column: { table: 'agents', column: 'id', origin: 'module-export' }, value: 'agent-1' },
    { column: { table: 'companies', column: 'id', origin: 'module-export' }, value: 'company-9' },
  ]);
  assert.deepEqual(rec, { id: 'agent-1', companyId: 'company-9', status: 'active', companyStatus: 'paused', runtimeConfig: {} });
});

test('getAgent (default path, S15/B1): the db passed to lookups is === the module db export, never the namespace', async () => {
  const mod = fakeDbModule({
    agent: { id: 'agent-1', companyId: 'company-1', status: 'active' },
    company: { status: 'active' },
  });
  const queried: unknown[] = [];
  const recordingModule: TaskProgressDbModule = {
    ...mod.module,
    db: new Proxy(mod.dbExport, {
      get(target, prop) {
        queried.push(prop);
        return Reflect.get(target, prop);
      },
    }),
  };
  const orm = fakeOrm();
  await getAgent('agent-1', {
    orm: orm.orm,
    loadDb: async () => recordingModule,
  });
  // The property accesses recorded THROUGH the db object handed to the lookups: must be
  // `query` reads on the export, and the namespace (agents/companies export names) must never
  // have been queried as if it were a db.
  assert.ok(queried.includes('query'), 'db.query was accessed on the module db export');
  assert.ok(!queried.includes('agents') && !queried.includes('companies'),
    'the module namespace was never used as the db (B1)');
});

/**
 * S19c: the B1 `!dbSource` throw had no coverage — every default-path test handed `loadDb` a
 * COMPLETE fake module, so the falsy branch never ran. Delete the throw (or let a loader
 * regress to a module without `db`) and previously the bridge limped into `db.query` and died
 * with an opaque TypeError deep in the lookup. This resolves the seam to `{}` — no `db` — and
 * pins the loud guard instead: throws at the seam, before any load bookkeeping beyond the one
 * loadDb call and before any eq/lookup. The cast is the single-step, checked
 * `Partial<TaskProgressDbModule> -> TaskProgressDbModule` form (comparable via the interface),
 * so it stays inside what the S18/S19a bridge lint rules allow.
 */
test('getAgent (S19c/B1 guard): a loaded module with no `db` throws at the seam, not deep in the lookup', async () => {
  let loadCalls = 0;
  const noDbModule: Partial<TaskProgressDbModule> = {};
  const orm = fakeOrm();
  await assert.rejects(
    () =>
      getAgent('agent-1', {
        orm: orm.orm,
        loadDb: async () => {
          loadCalls += 1;
          return noDbModule as TaskProgressDbModule;
        },
      }),
    /getAgent: no db source/,
    'a falsy dbSource must hit the loud B1 guard, not a downstream db.query TypeError',
  );
  assert.equal(loadCalls, 1, 'the module was loaded — the guard fires on what it yielded');
  assert.deepEqual(orm.where, [], 'no eq ran — the throw precedes every lookup');
});

test('getAgent (S16): injected db WITHOUT tables fails loudly instead of silently using {}', async () => {
  const db = fakeDb({
    agent: { id: 'agent-1', companyId: 'company-1', status: 'active' },
    company: { status: 'active' },
  });
  const orm = fakeOrm();
  await assert.rejects(
    () => getAgent('agent-1', { db, orm: orm.orm }),
    /injected `sources\.db` requires `sources\.tables`/,
    'an injected db with no tables must NOT degrade to {} (the S13 blind spot)',
  );
  assert.deepEqual(db.agentLookups, [], 'the lookup never runs — the failure is up-front');
  assert.deepEqual(orm.where, [], 'no eq was recorded against blind {} tables');
});

// ─── redisClaimClient: fail-open on redis errors (softs S11) ─────────────────────────────
//
// The claim is at-least-once by design: a redis failure must NOT drop the notification on
// every replica. Flip the catch to `return false` (fail closed) and these fail.

function fakeClaimClient(behaviour: { results?: Array<'OK' | null>; error?: Error }): RedisClaimCommands & {
  calls: Array<{ key: string; value: string; ttl: number; mode: string; nx: string }>;
} {
  const calls: Array<{ key: string; value: string; ttl: number; mode: string; nx: string }> = [];
  let i = 0;
  return {
    calls,
    set: async (key, value, mode, ttl, nx) => {
      calls.push({ key, value, ttl, mode, nx });
      if (behaviour.error) throw behaviour.error;
      const results = behaviour.results ?? ['OK'];
      return results[Math.min(i++, results.length - 1)] ?? null;
    },
  };
}

async function captureWarns<T>(run: () => Promise<T>): Promise<{ result: T; logged: Array<{ msg: string; data?: unknown }> }> {
  const original = console.warn;
  const logged: Array<{ msg: string; data?: unknown }> = [];
  console.warn = (msg?: unknown, data?: unknown) => {
    logged.push({ msg: String(msg), data });
  };
  try {
    const result = await run();
    return { result, logged };
  } finally {
    console.warn = original;
  }
}

test('redisClaimClient: SET NX EX contract — first claim true, key already held false (S11)', async () => {
  const client = fakeClaimClient({ results: ['OK', null] });
  const claim = redisClaimClient(client);
  assert.equal(await claim.claim('k1', 900), true);
  assert.equal(await claim.claim('k1', 900), false, 'SET NX returns nil when another replica holds the key');
  assert.deepEqual(client.calls, [
    { key: 'k1', value: '1', ttl: 900, mode: 'EX', nx: 'NX' },
    { key: 'k1', value: '1', ttl: 900, mode: 'EX', nx: 'NX' },
  ]);
});

test('redisClaimClient: a rejected SET fails OPEN (claim true + warn), never drops (S11)', async () => {
  const client = fakeClaimClient({ error: new Error('ECONNREFUSED') });
  const claim = redisClaimClient(client);
  const { result, logged } = await captureWarns(() =>
    claim.claim(taskProgressClaimKey(progressEvent()), TASK_PROGRESS_CLAIM_TTL_SECONDS),
  );
  assert.equal(result, true, 'fail OPEN: redis down must not silence every replica');
  assert.equal(logged.length, 1, 'the fallback is loud, not silent');
  assert.match(logged[0]!.msg, /claim failed; delivering anyway/);
  assert.deepEqual(logged[0]!.data, {
    key: 'concierge-signal:seen:company-1:task-1:run-1:started',
    error: 'ECONNREFUSED',
  });
});

test('redisClaimClient: redis down end-to-end — the event is still claimed AND delivered (S11)', async () => {
  // The bridge's real failure mode: redis unreachable → every replica must still deliver
  // (at-least-once), not collectively drop the notification. Fail-closed catch → 'skipped:duplicate'.
  const client = fakeClaimClient({ error: new Error('READONLY You can’t write against a read only replica.') });
  const delivered: string[] = [];
  const deps = buildTaskProgressBridgeDeps({
    claimClient: redisClaimClient(client),
    getAgent: async () => AGENT,
    getTaskOrigin: async () => ({ threadId: 'thread-42' }),
    deliver: async (_a, threadId) => {
      delivered.push(threadId);
      return true;
    },
    // This cell asserts claim fail-OPEN + delivery, not the SSE broadcast: inject notify so
    // the default publisher (real ioredis) never opens a socket against the CI Redis port.
    notify: async () => {},
    log: { warn: () => {} },
  });
  const { result: outcome, logged } = await captureWarns(() => handleTaskProgressEvent(deps, progressEvent()));
  assert.equal(outcome, 'queued', 'a redis outage must not drop the notification (fail open)');
  assert.deepEqual(delivered, ['thread-42'], 'the signal still reaches deliver');
  assert.equal(client.calls.length, 1);
  assert.ok(
    logged.some((w) => /claim failed; delivering anyway/.test(w.msg)),
    'the fail-open fallback was logged',
  );
});

test('bridge: idempotent per process; the reset hook restarts it (S1)', async () => {
  await __resetTaskProgressSignalBridgeForTests();
  const subs: FakeSubscriber[] = [];
  const make = () => {
    const s = new FakeSubscriber();
    subs.push(s);
    return s;
  };
  startTaskProgressSignalBridge({ ...bridgeOptions(new FakeSubscriber()), createSubscriber: make });
  startTaskProgressSignalBridge({ ...bridgeOptions(new FakeSubscriber()), createSubscriber: make });
  assert.equal(subs.length, 1, 'the second start must not open a second subscriber');

  await __resetTaskProgressSignalBridgeForTests();
  startTaskProgressSignalBridge({ ...bridgeOptions(new FakeSubscriber()), createSubscriber: make });
  assert.equal(subs.length, 2, 'after the reset the bridge opens a fresh subscriber');
  assert.deepEqual(subs[1]!.patterns, ['sse:*']);
  await __resetTaskProgressSignalBridgeForTests();
});

// ─── TN-ORIGIN focused (H2): getTaskOriginFromDb scoped lookup + explicit skips + errors ──

test('getTaskOriginFromDb: company+AGENT-scoped getChatTask lookup (R8) and origin passthrough', async () => {
  const mod = fakeDbModule({ task: { sourceThreadId: 'thread-origin' } });
  const res = await getTaskOriginFromDb(progressEvent(), { loadDb: mod.loadDb });
  assert.deepEqual(res, { threadId: 'thread-origin' });
  assert.deepEqual(mod.originLookups, [
    { scope: { companyId: 'company-1', agentId: 'agent-1' }, input: { id: 'task-1' } },
  ], 'the lookup MUST carry both company AND agent scope — dropping either is C-SCOPE-LOOKUP');
});

test('getTaskOriginFromDb: missing task -> explicit task-not-found skip, no pin fallback (H2)', async () => {
  const mod = fakeDbModule({ task: null });
  assert.deepEqual(await getTaskOriginFromDb(progressEvent(), { loadDb: mod.loadDb }), { skip: 'task-not-found' });
});

test('getTaskOriginFromDb: null source_thread_id -> explicit missing-origin skip (H2, legacy rows)', async () => {
  const mod = fakeDbModule({ task: { sourceThreadId: null } });
  assert.deepEqual(await getTaskOriginFromDb(progressEvent(), { loadDb: mod.loadDb }), { skip: 'missing-origin' });
});

test('getTaskOriginFromDb: DB ERROR propagates — never a silent skip (C3)', async () => {
  const mod = fakeDbModule({ taskError: new Error('connection reset') });
  await assert.rejects(
    () => getTaskOriginFromDb(progressEvent(), { loadDb: mod.loadDb }),
    /connection reset/,
  );
});

test('taskProgressOriginScope: deterministic distinct origin-bound session scope', () => {
  assert.equal(taskProgressOriginScope('agui:agent-1', 'thread-42'), 'agui:agent-1::origin:thread-42');
  assert.notEqual(taskProgressOriginScope('agui:agent-1', 'thread-42'), 'agui:agent-1');
});

// ─── TN lifecycle focused (H4, L supplements to the real-service B cells) ────────────────
//
// Focused state-machine checks against fakes: ACK readiness, concurrent start, failed start,
// stop-before-ACK, ACK failure, idempotent stop, borrowed clients, in-flight drain and the
// drain timeout. The REAL-service exit-proof variants of every one of these run as B cells in
// task-notification-boundary.test.ts (reconciliation C8) — focused tests never replace them.

test('TN-LIFE: ready resolves on the psubscribe ACK (B-SUB focused)', async () => {
  await __resetTaskProgressSignalBridgeForTests();
  const sub = new FakeSubscriber();
  const handle = startTaskProgressSignalBridge({ ...bridgeOptions(sub), createSubscriber: () => sub });
  await handle.ready;
  assert.deepEqual(sub.patterns, ['sse:*']);
  const report = await handle.stop();
  assert.equal(report.punsubscribed, true);
  await __resetTaskProgressSignalBridgeForTests();
});

test('TN-LIFE: concurrent starts settle on ONE subscription and ONE handle (START-CONCURRENT focused)', async () => {
  await __resetTaskProgressSignalBridgeForTests();
  const sub = new FakeSubscriber();
  let releaseAck: () => void = () => {};
  sub.subscribeGate = new Promise<void>((r) => (releaseAck = r)); // no ACK yet: the start is in flight
  const make = () => sub;
  const h1 = startTaskProgressSignalBridge({ ...bridgeOptions(sub), createSubscriber: make });
  const h2 = startTaskProgressSignalBridge({ ...bridgeOptions(sub), createSubscriber: make });
  assert.equal(h1, h2, 'the singleton is installed BEFORE the ACK — concurrent starts share it');
  releaseAck();
  await h1.ready;
  assert.equal(sub.patterns.length, 1, 'exactly one psubscribe across concurrent starts');
  await h1.stop();
  await __resetTaskProgressSignalBridgeForTests();
});

test('TN-LIFE: failed start rejects ready and allows a clean retry (START-FAIL-RETRY focused)', async () => {
  await __resetTaskProgressSignalBridgeForTests();
  const bad = new FakeSubscriber();
  bad.failSubscribe = new Error('subscribe refused');
  const handle = startTaskProgressSignalBridge({ ...bridgeOptions(bad), createSubscriber: () => bad });
  await assert.rejects(() => handle.ready, /subscribe refused/);
  await new Promise((r) => setImmediate(r));
  const good = new FakeSubscriber();
  const retry = startTaskProgressSignalBridge({ ...bridgeOptions(good), createSubscriber: () => good });
  await retry.ready; // retry must not be poisoned by the failed start
  assert.equal(good.patterns.length, 1);
  await retry.stop();
  await __resetTaskProgressSignalBridgeForTests();
});

test('TN-LIFE: stop before the ACK settles deterministically, never hangs (STOP-BEFORE-ACK focused)', async () => {
  await __resetTaskProgressSignalBridgeForTests();
  const sub = new FakeSubscriber();
  sub.subscribeGate = new Promise<void>(() => undefined); // the ACK never arrives
  const handle = startTaskProgressSignalBridge({
    ...bridgeOptions(sub),
    createSubscriber: () => sub,
    drainTimeoutMs: 200, // bounded-settling cell — the ONLY kind of cell that waits on a bound
  });
  const report = await handle.stop();
  assert.equal(sub.offCalls >= 1, true, 'the exact pmessage handler was detached');
  assert.equal(report.punsubscribed, true);
  assert.equal(report.timedOut, false, 'no admitted work: stop settles even though the ACK never came');
  await __resetTaskProgressSignalBridgeForTests();
});

test('TN-LIFE: idempotent stop — repeated calls share one settled report (STOP-IDEMPOTENT focused)', async () => {
  await __resetTaskProgressSignalBridgeForTests();
  const sub = new FakeSubscriber();
  const handle = startTaskProgressSignalBridge({ ...bridgeOptions(sub), createSubscriber: () => sub });
  await handle.ready;
  const [a, b] = await Promise.all([handle.stop(), handle.stop()]);
  assert.equal(a, b, 'stop is idempotent (same promise/report)');
  await __resetTaskProgressSignalBridgeForTests();
});

test('TN-LIFE: borrowed clients are never closed by stop (STOP-BORROWED-CLIENTS focused)', async () => {
  await __resetTaskProgressSignalBridgeForTests();
  const sub = new FakeSubscriber();
  let claimClosed = false;
  const borrowedClaim = {
    claim: async (_key: string, _ttl: number) => true,
    close() {
      claimClosed = true;
    },
  };
  const handle = startTaskProgressSignalBridge({
    ...bridgeOptions(sub),
    createSubscriber: () => sub,
    claimClient: borrowedClaim,
  });
  await handle.ready;
  const report = await handle.stop();
  assert.equal(report.closedOwnedClients.length, 0, 'injected subscriber+claim are caller-owned');
  assert.equal(report.unsettled.length, 0);
  assert.equal(sub.quitCalls, 0, 'the bridge never quits a borrowed subscriber');
  assert.equal(claimClosed, false);
  await borrowedClaim.claim('any', 1); // still caller-usable after stop
  await __resetTaskProgressSignalBridgeForTests();
});

test('TN-LIFE: stop drains admitted deliveries; later events are refused (STOP-INFLIGHT focused)', async () => {
  await __resetTaskProgressSignalBridgeForTests();
  const sub = new FakeSubscriber();
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  let delivered = 0;
  const handle = startTaskProgressSignalBridge({
    ...bridgeOptions(sub, {
      deliver: async () => {
        await gate;
        delivered += 1;
        return true;
      },
    }),
    createSubscriber: () => sub,
    drainTimeoutMs: 5_000,
  });
  await handle.ready;
  sub.emit('sse:company-1', JSON.stringify({ type: 'chat_task_progress', ...progressEvent() }));
  await new Promise((r) => setImmediate(r));
  const stopP = handle.stop();
  await new Promise((r) => setImmediate(r));
  // New admissions refused after stop began:
  sub.emit('sse:company-1', JSON.stringify({ type: 'chat_task_progress', ...progressEvent({ runId: 'run-late' }) }));
  release();
  const report = await stopP;
  assert.deepEqual(
    { admitted: report.admitted, completed: report.completed, pending: report.pending, drained: report.drained },
    { admitted: 1, completed: 1, pending: 0, drained: true },
  );
  assert.equal(delivered, 1, 'the admitted delivery was NOT cancelled');
  await new Promise((r) => setImmediate(r));
  assert.equal(delivered, 1, 'the post-stop event never entered delivery');
  await __resetTaskProgressSignalBridgeForTests();
});

test('TN-LIFE: drain timeout FAILS stop with counts (DRAIN-TIMEOUT focused; timeout is never a pass)', async () => {
  await __resetTaskProgressSignalBridgeForTests();
  const sub = new FakeSubscriber();
  let release: () => void = () => {};
  const gate = new Promise<void>((r) => (release = r));
  const handle = startTaskProgressSignalBridge({
    ...bridgeOptions(sub, { deliver: async () => { await gate; return true; } }),
    createSubscriber: () => sub,
    drainTimeoutMs: 150, // shortened bound for the deterministic timeout cell
  });
  await handle.ready;
  sub.emit('sse:company-1', JSON.stringify({ type: 'chat_task_progress', ...progressEvent() }));
  await new Promise((r) => setImmediate(r));
  const err = await handle.stop().then(
    () => null,
    (e: unknown) => e,
  );
  release();
  assert.ok(err instanceof TaskProgressBridgeStopError, `stop must REJECT on timeout, got ${String(err)}`);
  const report = (err as InstanceType<typeof TaskProgressBridgeStopError>).report;
  assert.equal(report.timedOut, true);
  assert.equal(report.admitted, 1);
  assert.equal(report.completed, 0);
  assert.equal(report.pending, 1);
  await __resetTaskProgressSignalBridgeForTests();
});

test('TN-LIFE: restart never reuses the closed subscriber (RESTART-FRESH-CLIENTS focused)', async () => {
  await __resetTaskProgressSignalBridgeForTests();
  const subs: FakeSubscriber[] = [];
  const make = () => {
    const s = new FakeSubscriber();
    subs.push(s);
    return s;
  };
  const first = startTaskProgressSignalBridge({ ...bridgeOptions(new FakeSubscriber()), createSubscriber: make });
  await first.ready;
  await first.stop();
  await __resetTaskProgressSignalBridgeForTests();
  const second = startTaskProgressSignalBridge({ ...bridgeOptions(new FakeSubscriber()), createSubscriber: make });
  await second.ready;
  assert.equal(subs.length, 2);
  assert.notEqual(subs[0], subs[1], 'a restart uses fresh clients, never the closed ones');
  await second.stop();
  await __resetTaskProgressSignalBridgeForTests();
});

// ─── S17: compile-time pins on the REAL `@tourbillon/db` export shapes ──────────────────
//
// Type-level only (no runtime assertions — the runtime suite stays at 21 tests). Enforced by
// `tsc --noEmit` on apps/web. Background: `loadRealDbModule` used to launder the whole module
// through `as unknown as TaskProgressDbModule`, so a shape drift in `@tourbillon/db` was only
// visible through the S15 fake-module probe. The source now pins the real exports twice: the
// slice object literal `satisfies TaskProgressDbModule`, and both loader signatures are
// annotated `RealDbModuleSlice` (the module's ACTUAL export types). These assertions make the
// pin itself mutation-testable:
//   - drift in the real exports (e.g. `db` loses `query.agents`, a table loses `id`) -> the
//     source `satisfies` AND S17RealDbExportsMatchContract go red;
//   - loosening the loaders back toward `as unknown as TaskProgressDbModule` -> the interface's
//     minimal `db` (`{ query }`) no longer matches the annotated real types, so
//     S17LoadPathCarriesRealDbTypes / S17DbIsRealNotQueryShim go red (tsc).

type Assert<T extends true> = T;

/** The real exports still satisfy the bridge's own contract (the drift the cast hid). */
export type S17RealDbExportsMatchContract = Assert<
  RealDbModuleSlice extends TaskProgressDbModule ? true : false
>;

/** The default loader hands out the REAL module types — not an erased `as unknown as` shadow. */
export type S17LoadPathCarriesRealDbTypes = Assert<
  Awaited<ReturnType<typeof loadRealDbModule>> extends RealDbModuleSlice ? true : false
>;

/** The slice builder itself still returns the REAL export types (not an erased cast). */
export type S17SliceMatchesRealExports = Assert<
  ReturnType<typeof sliceRealDbModule> extends RealDbModuleSlice ? true : false
>;

/** Positive control for the pin above: the `db` on that path is the real drizzle client
 * (richer than the interface's `{ query }` shim), so an erasure cannot pass unnoticed. */
export type S17DbIsRealNotQueryShim = Assert<
  Awaited<ReturnType<typeof loadRealDbModule>>['db'] extends { query: unknown; select: unknown }
    ? true
    : false
>;

// ─── S19b: compile-time pins on the chat call-site seam (ChatAgentSeam) ─────────────────
//
// realDeliver widens the bridge record to Agent through the named `ChatAgentSeam`
// (Pick<Agent, 'id' | 'companyId' | 'status'>), replacing S18's `as Partial<Agent> as Agent`.
// The call-site assertion steps pass via TS's COMPARABLE relation (Agent['status'] is a
// drizzle enum union vs the record's string), so a naive `record extends seam` pin would be
// wrongly red. These pins witness the strictness that actually matters instead:
//   - loosening the seam back toward `Partial<Agent>` -> S19bSeamIsNotOptionalShadow goes red
//     (a Partial IS assignable to itself, so the conditional flips);
//   - swapping/removing a seam key -> S19bSeamKeysAreExact / S19bRecordCoversSeam go red;
//   - Agent column drift (e.g. `status` becomes a number) -> S19bSeamTypesFitRecord goes red
//     alongside the call-site cast.

/** The seam is EXACTLY the three consumed Agent keys — no quiet key swaps or additions. */
export type S19bSeamKeysAreExact = Assert<
  [Exclude<keyof ChatAgentSeam, 'id' | 'companyId' | 'status'>,
    Exclude<'id' | 'companyId' | 'status', keyof ChatAgentSeam>] extends [never, never]
    ? true
    : false
>;

/** The seam's keys are REQUIRED, not an optional shadow of Agent: this is precisely what
 * makes `Pick` a stricter first cast leg than S18's `as Partial<Agent> as Agent` (whose
 * optional keys were only checked where the record happened to share them). */
export type S19bSeamIsNotOptionalShadow = Assert<Partial<Agent> extends ChatAgentSeam ? false : true>;

/** The bridge record still PROVIDES every seam key — drop or rename one on
 * TaskProgressAgentRecord and this goes red (the call-site cast alone would stay comparable). */
export type S19bRecordCoversSeam = Assert<
  Exclude<keyof ChatAgentSeam, keyof TaskProgressAgentRecord> extends never ? true : false
>;

/** The Agent-derived seam types still fit the record's declared field types (direction that
 * IS strict-assignable: enum union -> string). Column drift on Agent turns this red. */
export type S19bSeamTypesFitRecord = Assert<
  [ChatAgentSeam['id'], ChatAgentSeam['companyId'], ChatAgentSeam['status']] extends [
    TaskProgressAgentRecord['id'],
    TaskProgressAgentRecord['companyId'],
    TaskProgressAgentRecord['status'],
  ]
    ? true
    : false
>;
