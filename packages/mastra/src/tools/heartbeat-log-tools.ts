/**
 * #343: read-only heartbeat introspection.
 *
 * `listMyHeartbeats` / `getHeartbeatLog` let an agent look back at heartbeat_runs (and the
 * observability steps already stored for a run). Default scope is the caller. The dashboard
 * chat concierge may also read runs for agents it manages in the same company (reports-to
 * chain). No cross-company reads. No new table and no migration — the Board UI already
 * stores these rows.
 *
 * This does not subscribe to status ticks and does not unpark #280. Company Computer is
 * untouched. `short_lived_jwt` is never selected.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { createTool } from '@mastra/core/tools';
import { and, asc, desc, eq, lt, or } from 'drizzle-orm';
import {
  agentObservabilityEvents,
  agents,
  companies,
  heartbeatRuns,
  type HeartbeatStatus,
} from '@tourbillon/db';
import {
  HEARTBEAT_STATUSES,
  collectSecretValueEntries,
  redactAgentSecretsDeep,
  scrubSecretValues,
} from '@tourbillon/shared';
import { z } from 'zod';
import { scrubKnownSecretValues } from '../observability/secret-value-redaction';
import { extractToolRuntimeContext, type ToolRuntimeContext } from './api-client';
import { toolDb } from './tool-db';

export const HEARTBEAT_LIST_DEFAULT_LIMIT = 20;
export const HEARTBEAT_LIST_MAX_LIMIT = 50;
export const HEARTBEAT_LOG_EVENT_DEFAULT_LIMIT = 20;
export const HEARTBEAT_LOG_EVENT_MAX_LIMIT = 50;
/** Steps past this window are not returned (`eventsTruncated`). Avoids a migration for paging. */
export const HEARTBEAT_LOG_EVENT_FETCH_CAP = 100;
export const HEARTBEAT_SUMMARY_MAX_CHARS = 400;
export const HEARTBEAT_LOG_TEXT_MAX_CHARS = 2_000;
export const HEARTBEAT_LOG_TOTAL_MAX_CHARS = 8_000;

const STATUS_SET = new Set<string>(HEARTBEAT_STATUSES);

/** Snapshot keys safe to echo. Everything else (payloads, notes, tokens, callback URLs) is dropped. */
const SNAPSHOT_KEYS = [
  'wakeReason',
  'kind',
  'chatTaskId',
  'taskId',
  'agentName',
  'agentUrlKey',
  'approvalId',
  'approvalStatus',
  'modelId',
  'providerName',
] as const;

const SENSITIVE_KEY =
  /(pass(word|phrase)?|secret|token|jwt|api[-_]?key|authori[sz]ation|cookie|credential|private[-_]?key)/i;

export interface HeartbeatLogAgent {
  id: string;
  companyId: string;
  reportsToId: string | null;
  runtimeConfig: unknown;
}

export interface HeartbeatLogRun {
  id: string;
  companyId: string;
  agentId: string;
  invocationSource: string;
  status: string;
  errorText: string | null;
  startedAt: Date;
  finishedAt: Date | null;
  contextSnapshot: unknown;
}

export interface HeartbeatLogEvent {
  id: string;
  companyId: string;
  heartbeatRunId: string;
  eventType: string;
  name: string;
  status: string;
  toolId: string | null;
  inputPreview: string | null;
  outputPreview: string | null;
  errorText: string | null;
  durationMs: number | null;
  occurredAt: Date;
}

export interface HeartbeatLogListQuery {
  companyId: string;
  agentId: string;
  limit: number;
  before: { startedAt: Date; id: string } | null;
  status?: string;
}

export interface HeartbeatLogStore {
  getAgent(agentId: string): Promise<HeartbeatLogAgent | null>;
  listAgentsInCompany(
    companyId: string,
  ): Promise<Array<Pick<HeartbeatLogAgent, 'id' | 'companyId' | 'reportsToId'>>>;
  companySettings(companyId: string): Promise<unknown>;
  listRuns(query: HeartbeatLogListQuery): Promise<HeartbeatLogRun[]>;
  getRun(runId: string): Promise<HeartbeatLogRun | null>;
  listEvents(query: {
    companyId: string;
    heartbeatRunId: string;
    offset: number;
    limit: number;
  }): Promise<HeartbeatLogEvent[]>;
}

const storeStorage = new AsyncLocalStorage<HeartbeatLogStore>();

/** Tests inject a store here. Production uses Postgres when no store is active. */
export function withHeartbeatLogStore<T>(store: HeartbeatLogStore, fn: () => Promise<T>): Promise<T> {
  return storeStorage.run(store, fn);
}

function currentStore(): HeartbeatLogStore {
  return storeStorage.getStore() ?? productionStore;
}

/**
 * True when `targetId` reports (directly or through same-company managers) to `callerId`.
 * A hop that leaves the company ends the walk. Cycles end the walk.
 */
export function callerManagesAgent(
  callerId: string,
  targetId: string,
  companyId: string,
  roster: ReadonlyArray<Pick<HeartbeatLogAgent, 'id' | 'companyId' | 'reportsToId'>>,
): boolean {
  if (targetId === callerId) return true;
  const inCompany = new Map(
    roster.filter((agent) => agent.companyId === companyId).map((agent) => [agent.id, agent]),
  );
  const target = inCompany.get(targetId);
  if (!target) return false;
  let current = target.reportsToId;
  const seen = new Set<string>([target.id]);
  for (let hop = 0; current && hop < 16; hop += 1) {
    if (current === callerId) return true;
    if (seen.has(current)) return false;
    seen.add(current);
    const parent = inCompany.get(current);
    if (!parent) return false;
    current = parent.reportsToId;
  }
  return false;
}

/** Chat concierge only. Heartbeat / harness run ids are uuids and do not carry this flag. */
export function isConciergeContext(ctx: ToolRuntimeContext): boolean {
  if (ctx.concierge === true) return true;
  return typeof ctx.runId === 'string' && ctx.runId.startsWith('chat-');
}

type ScopeDenial = { ok: false; error: 'forbidden' | 'missing_scope'; code: string; message: string };
type ScopeOk = { ok: true; agentId: string; companyId: string };

function missingScope(): ScopeDenial {
  return {
    ok: false,
    error: 'missing_scope',
    code: 'missing_scope',
    message: 'Heartbeat log tools need the run context (agentId and companyId). Nothing was read.',
  };
}

async function resolveReadScope(
  ctx: ToolRuntimeContext,
  requestedAgentId: string | undefined,
  store: HeartbeatLogStore,
): Promise<ScopeOk | ScopeDenial> {
  if (!ctx.agentId || !ctx.companyId) return missingScope();
  const requested = requestedAgentId?.trim() || ctx.agentId;
  if (requested === ctx.agentId) return { ok: true, agentId: requested, companyId: ctx.companyId };

  const target = await store.getAgent(requested);
  if (target && target.companyId !== ctx.companyId) {
    return {
      ok: false,
      error: 'forbidden',
      code: 'cross_company',
      message: 'Heartbeat reads stay inside your company.',
    };
  }
  if (!isConciergeContext(ctx)) {
    return {
      ok: false,
      error: 'forbidden',
      code: 'own_scope_only',
      message: 'You can only read your own heartbeat runs.',
    };
  }
  if (!target) {
    return {
      ok: false,
      error: 'forbidden',
      code: 'not_managed',
      message: 'You can only read heartbeats for agents you manage in this company.',
    };
  }
  const roster = await store.listAgentsInCompany(ctx.companyId);
  if (!callerManagesAgent(ctx.agentId, requested, ctx.companyId, roster)) {
    return {
      ok: false,
      error: 'forbidden',
      code: 'not_managed',
      message: 'You can only read heartbeats for agents you manage in this company.',
    };
  }
  return { ok: true, agentId: requested, companyId: ctx.companyId };
}

function denialBody(denial: ScopeDenial): { error: string; code: string; message: string } {
  return { error: denial.error, code: denial.code, message: denial.message };
}

function capText(text: string, max: number): { text: string; truncated: boolean } {
  if (text.length <= max) return { text, truncated: false };
  if (max <= 1) return { text: '…', truncated: true };
  return { text: `${text.slice(0, max - 1)}…`, truncated: true };
}

function scrubCredentialShapes(text: string): string {
  return text.replace(/\b(Bearer|Basic)\s+(?!\[(?:redacted|REDACTED:))[^\s'"]+/gi, '$1 [redacted]');
}

function presentText(
  text: string | null | undefined,
  max: number,
  entries: Array<[string, string]>,
): { text: string | null; truncated: boolean } {
  if (typeof text !== 'string' || text.length === 0) return { text: null, truncated: false };
  const scrubbed = scrubCredentialShapes(scrubSecretValues(text, entries) as string);
  const known = scrubKnownSecretValues(scrubbed);
  const value = typeof known === 'string' ? known : scrubbed;
  const capped = capText(value, max);
  return { text: capped.text, truncated: capped.truncated };
}

function snapshotFields(snapshot: unknown): Record<string, string> {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return {};
  const src = snapshot as Record<string, unknown>;
  const out: Record<string, string> = {};
  for (const key of SNAPSHOT_KEYS) {
    const value = src[key];
    if (typeof value === 'string' && value.trim()) out[key] = value.trim();
  }
  return out;
}

function durationMs(startedAt: Date, finishedAt: Date | null): number | null {
  if (!finishedAt) return null;
  const ms = finishedAt.getTime() - startedAt.getTime();
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

function asDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

async function secretEntries(
  store: HeartbeatLogStore,
  companyId: string,
  agentIds: string[],
): Promise<Array<[string, string]>> {
  const configs: unknown[] = [];
  const settings = await store.companySettings(companyId);
  if (settings != null) configs.push(settings);
  for (const id of new Set(agentIds)) {
    const agent = await store.getAgent(id);
    if (agent && agent.companyId === companyId) configs.push(agent.runtimeConfig);
  }
  return configs.flatMap((config) => collectSecretValueEntries(config));
}

function compareRunsDesc(a: HeartbeatLogRun, b: HeartbeatLogRun): number {
  const delta = asDate(b.startedAt).getTime() - asDate(a.startedAt).getTime();
  if (delta !== 0) return delta;
  if (a.id === b.id) return 0;
  return a.id < b.id ? 1 : -1;
}

function isOlderThanCursor(run: HeartbeatLogRun, cursor: { startedAt: Date; id: string }): boolean {
  const runAt = asDate(run.startedAt).getTime();
  const cursorAt = cursor.startedAt.getTime();
  if (runAt < cursorAt) return true;
  if (runAt > cursorAt) return false;
  return run.id < cursor.id;
}

function projectRun(
  run: HeartbeatLogRun,
  entries: Array<[string, string]>,
  textMax: number,
): { row: Record<string, unknown>; truncated: boolean } {
  const snap = snapshotFields(run.contextSnapshot);
  const scrubbedSnap: Record<string, string> = {};
  let truncated = false;
  for (const [key, value] of Object.entries(snap)) {
    if (SENSITIVE_KEY.test(key)) continue;
    const presented = presentText(value, textMax, entries);
    if (presented.text) scrubbedSnap[key] = presented.text;
    if (presented.truncated) truncated = true;
  }
  const error = presentText(run.errorText, textMax, entries);
  if (error.truncated) truncated = true;
  const summaryBits = [run.status, run.invocationSource];
  if (scrubbedSnap.kind && scrubbedSnap.kind !== 'heartbeat') summaryBits.push(scrubbedSnap.kind);
  if (scrubbedSnap.chatTaskId) summaryBits.push(`chatTask ${scrubbedSnap.chatTaskId}`);
  if (error.text) summaryBits.push(error.text);
  const summary = capText(summaryBits.join(' · '), textMax);
  if (summary.truncated) truncated = true;
  return {
    truncated,
    row: redactAgentSecretsDeep({
      id: run.id,
      agentId: run.agentId,
      startedAt: asDate(run.startedAt).toISOString(),
      finishedAt: run.finishedAt ? asDate(run.finishedAt).toISOString() : null,
      durationMs: durationMs(asDate(run.startedAt), run.finishedAt ? asDate(run.finishedAt) : null),
      invocationSource: run.invocationSource,
      status: run.status,
      summary: summary.text,
      error: error.text,
      ...scrubbedSnap,
      truncated,
    }),
  };
}

interface PresentedStep {
  eventType: string;
  name: string;
  status: string;
  toolId: string | null;
  occurredAt: string;
  durationMs: number | null;
  input: string | null;
  output: string | null;
  error: string | null;
}

function presentStep(event: HeartbeatLogEvent, entries: Array<[string, string]>): { step: PresentedStep; truncated: boolean } {
  const input = presentText(event.inputPreview, HEARTBEAT_LOG_TEXT_MAX_CHARS, entries);
  const output = presentText(event.outputPreview, HEARTBEAT_LOG_TEXT_MAX_CHARS, entries);
  const error = presentText(event.errorText, HEARTBEAT_LOG_TEXT_MAX_CHARS, entries);
  return {
    truncated: input.truncated || output.truncated || error.truncated,
    step: {
      eventType: event.eventType,
      name: event.name,
      status: event.status,
      toolId: event.toolId,
      occurredAt: asDate(event.occurredAt).toISOString(),
      durationMs: event.durationMs,
      input: input.text,
      output: output.text,
      error: error.text,
    },
  };
}

function applyStepBudget(steps: PresentedStep[]): { steps: PresentedStep[]; truncated: boolean } {
  let used = 0;
  const kept: PresentedStep[] = [];
  for (const step of steps) {
    const cost = (step.input?.length ?? 0) + (step.output?.length ?? 0) + (step.error?.length ?? 0);
    if (kept.length > 0 && used + cost > HEARTBEAT_LOG_TOTAL_MAX_CHARS) {
      return { steps: kept, truncated: true };
    }
    kept.push(step);
    used += cost;
  }
  return { steps: kept, truncated: false };
}

const listMyHeartbeatsTool = createTool({
  id: 'listMyHeartbeats',
  description:
    'Read-only. List recent heartbeat runs (time, trigger, status, duration, short summary or error). ' +
    'Default scope is your own runs. In concierge chat you may pass agentId for an agent you manage in this same company — never another company. ' +
    'When a Run Task fails or is parked, call this and then getHeartbeatLog before you explain what happened. ' +
    'Do not call this on every status tick; ticks are notifications, not a new turn. ' +
    `Page with before (run id) and limit (max ${HEARTBEAT_LIST_MAX_LIMIT}).`,
  inputSchema: z.object({
    agentId: z
      .string()
      .optional()
      .describe('Omit for your own runs. Concierge chat may pass an agent you manage in this company.'),
    limit: z.number().int().min(1).max(HEARTBEAT_LIST_MAX_LIMIT).optional(),
    before: z.string().optional().describe('Run id from the previous page. Returns older runs only.'),
    status: z.string().optional().describe('Filter by heartbeat status, e.g. failed.'),
  }),
  execute: async (inputData, { requestContext }) => {
    const ctx = extractToolRuntimeContext(requestContext);
    const store = currentStore();
    const scope = await resolveReadScope(ctx, inputData.agentId, store);
    if (!scope.ok) return denialBody(scope);
    if (inputData.status && !STATUS_SET.has(inputData.status)) {
      return { error: 'invalid_status', code: 'invalid_status', message: 'Unknown heartbeat status.' };
    }
    const limit = clampInt(inputData.limit, HEARTBEAT_LIST_DEFAULT_LIMIT, 1, HEARTBEAT_LIST_MAX_LIMIT);
    let cursor: { startedAt: Date; id: string } | null = null;
    if (inputData.before?.trim()) {
      const cursorRun = await store.getRun(inputData.before.trim());
      if (!cursorRun || cursorRun.companyId !== scope.companyId || cursorRun.agentId !== scope.agentId) {
        return {
          error: 'invalid_cursor',
          code: 'invalid_cursor',
          message: 'Cursor is not a heartbeat run in this scope.',
        };
      }
      cursor = { startedAt: asDate(cursorRun.startedAt), id: cursorRun.id };
    }
    const fetched = await store.listRuns({
      companyId: scope.companyId,
      agentId: scope.agentId,
      limit: limit + 1,
      before: cursor,
      status: inputData.status,
    });
    let rows = fetched.filter((run) => run.companyId === scope.companyId && run.agentId === scope.agentId);
    if (inputData.status) rows = rows.filter((run) => run.status === inputData.status);
    if (cursor) rows = rows.filter((run) => isOlderThanCursor(run, cursor as { startedAt: Date; id: string }));
    rows.sort(compareRunsDesc);
    const page = rows.slice(0, limit);
    const entries = await secretEntries(store, scope.companyId, [scope.agentId, ctx.agentId ?? scope.agentId]);
    const heartbeats = page.map((run) => projectRun(run, entries, HEARTBEAT_SUMMARY_MAX_CHARS).row);
    return {
      agentId: scope.agentId,
      heartbeats,
      count: heartbeats.length,
      hasMore: rows.length > limit,
      nextCursor: rows.length > limit ? page[page.length - 1]?.id ?? null : null,
    };
  },
});

const getHeartbeatLogTool = createTool({
  id: 'getHeartbeatLog',
  description:
    'Read-only. One heartbeat run: status, duration, redacted error text, and a page of steps (tool calls and model steps). ' +
    'Same scope as listMyHeartbeats — your own runs, or (concierge chat only) a same-company agent you manage. ' +
    'Secrets and credentials are removed. Text is truncated. Pass runId from listMyHeartbeats. ' +
    'Do not call this on every status tick. ' +
    `Page steps with offset and limit (max ${HEARTBEAT_LOG_EVENT_MAX_LIMIT}).`,
  inputSchema: z.object({
    runId: z.string().min(1).describe('Heartbeat run id from listMyHeartbeats.'),
    offset: z.number().int().min(0).max(HEARTBEAT_LOG_EVENT_FETCH_CAP).optional(),
    limit: z.number().int().min(1).max(HEARTBEAT_LOG_EVENT_MAX_LIMIT).optional(),
  }),
  execute: async (inputData, { requestContext }) => {
    const ctx = extractToolRuntimeContext(requestContext);
    if (!ctx.agentId || !ctx.companyId) return denialBody(missingScope());
    const store = currentStore();
    const run = await store.getRun(inputData.runId.trim());
    if (!run) return { error: 'not_found', code: 'not_found', message: 'Heartbeat run not found.' };
    if (run.companyId !== ctx.companyId) {
      return {
        error: 'forbidden',
        code: 'cross_company',
        message: 'Heartbeat reads stay inside your company.',
      };
    }
    const scope = await resolveReadScope(ctx, run.agentId, store);
    if (!scope.ok) return denialBody(scope);

    const entries = await secretEntries(store, scope.companyId, [run.agentId, ctx.agentId]);
    const projected = projectRun(run, entries, HEARTBEAT_LOG_TEXT_MAX_CHARS);
    const offset = clampInt(inputData.offset, 0, 0, HEARTBEAT_LOG_EVENT_FETCH_CAP);
    const limit = clampInt(inputData.limit, HEARTBEAT_LOG_EVENT_DEFAULT_LIMIT, 1, HEARTBEAT_LOG_EVENT_MAX_LIMIT);
    const fetched = await store.listEvents({
      companyId: scope.companyId,
      heartbeatRunId: run.id,
      offset: 0,
      limit: HEARTBEAT_LOG_EVENT_FETCH_CAP,
    });
    const events = fetched
      .filter((event) => event.companyId === scope.companyId && event.heartbeatRunId === run.id)
      .sort((a, b) => asDate(a.occurredAt).getTime() - asDate(b.occurredAt).getTime() || a.id.localeCompare(b.id));
    const window = events.slice(offset, offset + limit + 1);
    let truncated = projected.truncated || events.length >= HEARTBEAT_LOG_EVENT_FETCH_CAP;
    const presented = window.slice(0, limit).map((event) => {
      const step = presentStep(event, entries);
      if (step.truncated) truncated = true;
      return step.step;
    });
    const budgeted = applyStepBudget(presented);
    if (budgeted.truncated) truncated = true;
    const hasMore = window.length > limit || offset + limit < events.length;
    return redactAgentSecretsDeep({
      run: projected.row,
      steps: budgeted.steps,
      stepOffset: offset,
      stepLimit: limit,
      stepCount: budgeted.steps.length,
      hasMore,
      truncated,
      eventsTruncated: events.length >= HEARTBEAT_LOG_EVENT_FETCH_CAP,
    });
  },
});

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(value)));
}

export const HEARTBEAT_LOG_TOOLS = {
  listMyHeartbeatsTool,
  getHeartbeatLogTool,
};

export { listMyHeartbeatsTool, getHeartbeatLogTool };

const productionStore: HeartbeatLogStore = {
  async getAgent(agentId) {
    const [row] = await toolDb()
      .select({
        id: agents.id,
        companyId: agents.companyId,
        reportsToId: agents.reportsToId,
        runtimeConfig: agents.runtimeConfig,
      })
      .from(agents)
      .where(eq(agents.id, agentId))
      .limit(1);
    if (!row) return null;
    return {
      id: row.id,
      companyId: row.companyId,
      reportsToId: row.reportsToId,
      runtimeConfig: row.runtimeConfig,
    };
  },
  async listAgentsInCompany(companyId) {
    return toolDb()
      .select({
        id: agents.id,
        companyId: agents.companyId,
        reportsToId: agents.reportsToId,
      })
      .from(agents)
      .where(eq(agents.companyId, companyId));
  },
  async companySettings(companyId) {
    const [row] = await toolDb()
      .select({ settings: companies.settings })
      .from(companies)
      .where(eq(companies.id, companyId))
      .limit(1);
    return row?.settings ?? null;
  },
  async listRuns(query) {
    const where = and(
      eq(heartbeatRuns.companyId, query.companyId),
      eq(heartbeatRuns.agentId, query.agentId),
      query.status ? eq(heartbeatRuns.status, query.status as HeartbeatStatus) : undefined,
      query.before
        ? or(
            lt(heartbeatRuns.startedAt, query.before.startedAt),
            and(eq(heartbeatRuns.startedAt, query.before.startedAt), lt(heartbeatRuns.id, query.before.id)),
          )
        : undefined,
    );
    const rows = await toolDb()
      .select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        agentId: heartbeatRuns.agentId,
        invocationSource: heartbeatRuns.invocationSource,
        status: heartbeatRuns.status,
        errorText: heartbeatRuns.errorText,
        startedAt: heartbeatRuns.startedAt,
        finishedAt: heartbeatRuns.finishedAt,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      })
      .from(heartbeatRuns)
      .where(where)
      .orderBy(desc(heartbeatRuns.startedAt), desc(heartbeatRuns.id))
      .limit(query.limit);
    return rows.map((row) => ({
      id: row.id,
      companyId: row.companyId,
      agentId: row.agentId,
      invocationSource: row.invocationSource,
      status: row.status,
      errorText: row.errorText,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      contextSnapshot: row.contextSnapshot,
    }));
  },
  async getRun(runId) {
    const [row] = await toolDb()
      .select({
        id: heartbeatRuns.id,
        companyId: heartbeatRuns.companyId,
        agentId: heartbeatRuns.agentId,
        invocationSource: heartbeatRuns.invocationSource,
        status: heartbeatRuns.status,
        errorText: heartbeatRuns.errorText,
        startedAt: heartbeatRuns.startedAt,
        finishedAt: heartbeatRuns.finishedAt,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, runId))
      .limit(1);
    if (!row) return null;
    return {
      id: row.id,
      companyId: row.companyId,
      agentId: row.agentId,
      invocationSource: row.invocationSource,
      status: row.status,
      errorText: row.errorText,
      startedAt: row.startedAt,
      finishedAt: row.finishedAt,
      contextSnapshot: row.contextSnapshot,
    };
  },
  async listEvents(query) {
    const rows = await toolDb()
      .select({
        id: agentObservabilityEvents.id,
        companyId: agentObservabilityEvents.companyId,
        heartbeatRunId: agentObservabilityEvents.heartbeatRunId,
        eventType: agentObservabilityEvents.eventType,
        name: agentObservabilityEvents.name,
        status: agentObservabilityEvents.status,
        toolId: agentObservabilityEvents.toolId,
        inputPreview: agentObservabilityEvents.inputPreview,
        outputPreview: agentObservabilityEvents.outputPreview,
        errorText: agentObservabilityEvents.errorText,
        durationMs: agentObservabilityEvents.durationMs,
        occurredAt: agentObservabilityEvents.occurredAt,
      })
      .from(agentObservabilityEvents)
      .where(
        and(
          eq(agentObservabilityEvents.companyId, query.companyId),
          eq(agentObservabilityEvents.heartbeatRunId, query.heartbeatRunId),
        ),
      )
      .orderBy(asc(agentObservabilityEvents.occurredAt), asc(agentObservabilityEvents.id))
      .offset(query.offset)
      .limit(query.limit);
    return rows.flatMap((row) => {
      if (!row.heartbeatRunId) return [];
      return [
        {
          id: row.id,
          companyId: row.companyId,
          heartbeatRunId: row.heartbeatRunId,
          eventType: row.eventType,
          name: row.name,
          status: row.status,
          toolId: row.toolId,
          inputPreview: row.inputPreview,
          outputPreview: row.outputPreview,
          errorText: row.errorText,
          durationMs: row.durationMs,
          occurredAt: row.occurredAt,
        },
      ];
    });
  },
};
