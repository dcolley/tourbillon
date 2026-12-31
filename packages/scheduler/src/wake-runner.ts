import { db, agents, heartbeatRuns, companies, costEvents, issues, activityLog, approvals, type LlmProvider } from '@tourbillon/db';
import { eq, and, sql, lt } from 'drizzle-orm';
import {
  createDurableAgentWithSkills,
  createHeartbeatRuntimeContext,
  flushObservability,
  getInternalApiUrl,
  buildHeartbeatMemoryKeys,
  persistDurableRunId,
  resolveAgentGenerationOptions,
  toMastraCallOptions,
  type AgentGenerationOptions,
  clearAllHeartbeatThreads,
  buildHeartbeatTracingOptions,
  TripwireDetector,
  tripwireDetectorRegistry,
  runWithHeartbeatContext,
  registerKnownSecretValues,
  resolveAgentProviderRow,
  consumeApiErrorDetailsByRequestKey,
  storeApiErrorDetails,
} from '@tourbillon/mastra';
import type { HeartbeatJobData, AgentRuntimeConfig } from '@tourbillon/shared';
import {
  heartbeatStaleErrorText,
  resolveHeartbeatLivenessConfig,
  resolveModelProviderConfig,
  modelProviderOverridesFromAgent,
  toLlmProviderRecord,
  isAgentBudgetExceeded,
  isMastraTracingEnabled,
  isHarnessAdapter,
  parseCompanySettings,
  createTraceLogger,
  canForceKillHeartbeat,
  effectiveHeartbeatTimeoutSec,
  TASK_SCOPED_WAKE_REASONS,
  TERMINAL_HEARTBEAT_STATUSES,
} from '@tourbillon/shared';
import { buildRunWakeMessage, createDrizzleWakeContextRepo } from './wake-context';
import type { Agent as AgentRecord } from '@tourbillon/db';
import { randomUUID } from 'crypto';
import { AgentTokenConfigError, mintRunToken, runTokenTtlSec } from '@tourbillon/shared/agent-token';
import { runWithHarness, type HarnessRunResult } from './adapters/harness-adapter';
import { dispatchHermesHeartbeat } from './adapters/hermes-adapter';
import {
  deriveHermesCallbackBaseUrl,
  isHermesHarnessBind,
  parseHermesHarnessBind,
  type HermesHarnessBind,
} from '@tourbillon/shared/hermes-harness';
import { dispatchOpencodeHeartbeat } from './adapters/opencode-adapter';
import {
  deriveOpencodeCallbackBaseUrl,
  isOpencodeHarnessBind,
  parseOpencodeHarnessBind,
  type OpencodeHarnessBind,
} from '@tourbillon/shared/opencode-harness';
import { redisPub } from './redis-pub';
import { harnessErrorTextWithDetail } from './harness-error-text';
import {
  heartbeatAbortedError,
  isAbortLikeError,
  resolveHeartbeatFailureError,
  operatorForceKillError,
  OPERATOR_FORCE_KILL_REASON,
} from './heartbeat-abort';
import {
  findIssueToPark,
  hasMaterialWork,
  shouldParkIssue,
} from './park-helpers';
import { releaseWakeResources } from './wake-teardown';

/**
 * Error thrown when generation is truncated (finishReason: length).
 * Outer catch should NOT park when this error is thrown.
 */
export class TruncatedGenerationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TruncatedGenerationError';
  }
}

export type WakeRequest = HeartbeatJobData;

/** Harness Run Task success. The spread is the M10 capture; wake-runner-369 calls this. */
export function harnessWakeSuccess(runId: string, harnessResult: { outputText?: string }): WakeResult {
  return {
    runId,
    status: 'succeeded',
            ...(harnessResult.outputText ? { outputText: harnessResult.outputText } : {}),
  };
}

/** Durable Run Task success. The spread is the M10 capture; wake-runner-369 calls this. */
export function durableWakeSuccess(runId: string, durable: { outputText?: string }): WakeResult {
  return {
    runId,
    status: 'succeeded',
          ...(durable.outputText ? { outputText: durable.outputText } : {}),
  };
}

export interface WakeResult {
  runId: string;
  status: 'succeeded' | 'failed' | 'skipped';
  errorText?: string;
  /** PTTP-4 (#369): the run's final assistant text, when one was produced. Task settles copy it onto chat_tasks.result. */
  outputText?: string;
}

type WakeTracer = ReturnType<typeof createTraceLogger>;

/** In-process single-flight + follow-up queue per agent (replaces BullMQ dedupe). */
const agentLocks = new Map<string, Promise<void>>();
const agentFollowUps = new Map<string, WakeRequest[]>();

/** In-flight AbortControllers keyed by runId for operator force-kill. */
const runAbortControllers = new Map<string, AbortController>();

/**
 * Persist context budget snapshot before streaming for diagnostics.
 * Helps identify when tool schemas exceed reserves and cause provider rejections.
 */
async function persistContextBudgetSnapshot(
  runId: string,
  agentRecord: AgentRecord,
  generationOptions: AgentGenerationOptions | undefined,
  tracer: WakeTracer,
): Promise<void> {
  const runtimeConfig = agentRecord.runtimeConfig as AgentRuntimeConfig;
  const kind = isHarnessAdapter(agentRecord.adapterType) ? 'harness' : 'durable';
  
  const { resolveContextBudget, createContextBudgetSnapshot, parseCompanySettings } = await import('@tourbillon/shared');
  const { assembleAgentTools, assembleAgentSystemPrompt, prepareOnDemandTools } = await import('@tourbillon/mastra');
  
  const budget = resolveContextBudget({
    maxContextTokens: generationOptions?.maxContextTokens ?? runtimeConfig.model?.maxContextTokens,
    maxOutputTokens: generationOptions?.maxOutputTokens ?? runtimeConfig.model?.maxOutputTokens,
    kind,
  });
  
  // Assemble tools and system prompt to get accurate token estimates
  let toolSchemas: unknown[] | undefined;
  let systemPrompt: string | undefined;
  
  try {
    const company = await db.query.companies.findFirst({ 
      where: eq(companies.id, agentRecord.companyId) 
    });
    const companySettings = parseCompanySettings(company?.settings);
    
    const tools = await assembleAgentTools(agentRecord, {
      allowedMcpServerIds: company?.allowedMcpServerIds ?? [],
      companySettings,
    });
    // Step 0 sends core schemas plus search/load meta-tools, not the full permitted set.
    // The two meta-tools are injected by ToolSearchProcessor at step time; counting the
    // core set is the stable prefix the budget snapshot can see before the run starts.
    toolSchemas = Object.values(prepareOnDemandTools(agentRecord, tools).agentTools);
    
    systemPrompt = await assembleAgentSystemPrompt(agentRecord);
  } catch (err) {
    tracer.warn('failed to assemble tools/prompt for budget snapshot', {
      error: err instanceof Error ? err.message : String(err),
    });
  }
  
  const snapshot = createContextBudgetSnapshot({
    budget,
    kind,
    toolSchemas,
    systemPrompt,
  });
  
  tracer.info('context budget snapshot', snapshot);
  
  await db.update(heartbeatRuns)
    .set({
      contextSnapshot: sql`${heartbeatRuns.contextSnapshot} || ${JSON.stringify({ contextBudget: snapshot })}::jsonb`,
    })
    .where(eq(heartbeatRuns.id, runId));
}

interface TokenUsageResult {
  inputTokens: number;
  outputTokens: number;
  traceId?: string;
}

async function publishHeartbeatRunUpdate(
  companyId: string,
  runId: string,
  status: 'succeeded' | 'failed' | 'skipped',
  agentId: string,
): Promise<void> {
  await redisPub.publish(
    `sse:${companyId}`,
    JSON.stringify({ type: 'heartbeat_run_update', runId, status, agentId }),
  );
}

async function recordHeartbeatSuccess(
  runId: string,
  agentRecord: AgentRecord,
  companyId: string,
  provider: string,
  usage: TokenUsageResult,
): Promise<void> {
  const total = usage.inputTokens + usage.outputTokens;
  if (total > 0) {
    await db.insert(costEvents).values({
      agentId: agentRecord.id,
      companyId,
      runId,
      provider,
      model: agentRecord.modelId ?? 'unknown',
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      costCents: 0,
    });
    await db.update(agents)
      .set({ spentMonthlyTokens: sql`${agents.spentMonthlyTokens} + ${total}` })
      .where(eq(agents.id, agentRecord.id));
  }

  const runUpdates: { status: 'succeeded'; finishedAt: Date; errorText: null; traceId?: string } = {
    status: 'succeeded',
    finishedAt: new Date(),
    errorText: null,
  };
  if (usage.traceId) {
    runUpdates.traceId = usage.traceId;
  }

  await db.update(heartbeatRuns).set(runUpdates).where(eq(heartbeatRuns.id, runId));
  await publishHeartbeatRunUpdate(companyId, runId, 'succeeded', agentRecord.id);

  if (isMastraTracingEnabled()) {
    await flushObservability();
  }
}

async function recordHeartbeatFailure(
  runId: string,
  errorText: string,
  companyId: string,
  agentId: string,
): Promise<void> {
  if (isMastraTracingEnabled()) {
    await flushObservability().catch(() => undefined);
  }

  // Check if already terminal to avoid overwriting operator kill
  const existing = await db.query.heartbeatRuns.findFirst({
    where: eq(heartbeatRuns.id, runId),
    columns: { status: true, errorText: true },
  });

  // Do not overwrite if already terminal (#295 S295-S4: one shared set with the db
  // checkout-lock stale-run rule — `skipped` and `coalesced` included, so a late failure
  // never repaints a pre-flight skip or a coalesced run red).
  if (existing && TERMINAL_HEARTBEAT_STATUSES.has(existing.status)) {
    return;
  }

  await db.update(heartbeatRuns)
    .set({ status: 'failed', finishedAt: new Date(), errorText })
    .where(eq(heartbeatRuns.id, runId));

  await publishHeartbeatRunUpdate(companyId, runId, 'failed', agentId);
}

/**
 * #275: the run row is created before the assignee-mismatch check can fire, so a skipped
 * task wake needs its own terminal record: log and Jobs status must agree on `skipped`
 * (recordHeartbeatFailure would show a misleading red "failed" for a pre-flight no-op).
 */
async function recordHeartbeatSkip(
  runId: string,
  reason: string,
  companyId: string,
  agentId: string,
): Promise<void> {
  if (isMastraTracingEnabled()) {
    await flushObservability().catch(() => undefined);
  }

  // Check if already terminal to avoid overwriting operator kill
  const existing = await db.query.heartbeatRuns.findFirst({
    where: eq(heartbeatRuns.id, runId),
    columns: { status: true, errorText: true },
  });

  // #299 S299-S1: same shared set as recordHeartbeatFailure above. The old inline list
  // hand-stated succeeded/failed/cancelled/skipped and omitted `coalesced`, so a late
  // skip could repaint a coalesced run (and any future terminal member would have needed
  // a second edit here).
  if (existing && TERMINAL_HEARTBEAT_STATUSES.has(existing.status)) {
    return;
  }

  await db.update(heartbeatRuns)
    .set({ status: 'skipped', finishedAt: new Date(), errorText: reason })
    .where(eq(heartbeatRuns.id, runId));

  await publishHeartbeatRunUpdate(companyId, runId, 'skipped', agentId);
}

// #275 / #295 S295-S2: the task-scoped wake-reason set lives in @tourbillon/shared
// (TASK_SCOPED_WAKE_REASONS, imported above) — the single source of truth also consumed by
// apps/web/lib/retry-failed-heartbeat.ts. `approval_resolved` also carries a taskId, but it
// names a LINKED issue (context only — the requester usually owns none of them), so
// assignee-checking it failed every requester wake whose first linked issue belonged to
// another agent. Parity is pinned in
// packages/shared/src/task-scoped-wake-reasons.test.ts.

/**
 * Trigger an agent wake. Coalesces concurrent wakes per agent: if a run is active,
 * queues at most one follow-up (latest wins for assignment/timer).
 */
export async function triggerWake(wake: WakeRequest): Promise<WakeResult> {
  const started = await startWake(wake);
  if (started.status !== 'started') {
    return {
      runId: started.runId,
      status: 'skipped',
      errorText: started.errorText,
    };
  }
  return started.done;
}

export interface StartWakeResult {
  runId: string;
  status: 'started' | 'queued' | 'skipped';
  errorText?: string;
  /** Resolves when the wake fully finishes. */
  done: Promise<WakeResult>;
}

/**
 * Create heartbeat_runs promptly, then run LLM work in the background so HTTP
 * can redirect to `/heartbeat/{runId}` immediately.
 */
export async function startWake(wake: WakeRequest): Promise<StartWakeResult> {
  const lock = agentLocks.get(wake.agentId);
  if (lock) {
    agentFollowUps.set(wake.agentId, [wake]);
    createTraceLogger('wake', {
      agentId: wake.agentId,
      companyId: wake.companyId,
      wakeReason: wake.wakeReason,
    }).info('wake queued behind in-flight run');
    return {
      runId: '',
      status: 'queued',
      errorText: 'coalesced behind in-flight wake',
      done: Promise.resolve({
        runId: '',
        status: 'skipped',
        errorText: 'coalesced behind in-flight wake',
      }),
    };
  }

  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  agentLocks.set(wake.agentId, gate);

  let resolveRunId!: (runId: string) => void;
  const runIdReady = new Promise<string>((resolve) => {
    resolveRunId = resolve;
  });

  const done = runWake(wake, { onRunCreated: resolveRunId })
    .catch((err) => {
      const errorText = err instanceof Error ? err.message : String(err);
      resolveRunId('');
      return { runId: '', status: 'failed' as const, errorText };
    })
    .finally(() => {
      agentLocks.delete(wake.agentId);
      release();
      const next = agentFollowUps.get(wake.agentId);
      agentFollowUps.delete(wake.agentId);
      if (next?.[0]) {
        void startWake(next[0]).catch((err) => {
          createTraceLogger('wake', { agentId: wake.agentId }).error('follow-up wake failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
      }
    });

  const runId = await Promise.race([
    runIdReady,
    done.then((r) => r.runId),
  ]);

  if (!runId) {
    const result = await done;
    return {
      runId: '',
      status: 'skipped',
      errorText: result.errorText ?? 'wake skipped',
      done,
    };
  }

  return { runId, status: 'started', done };
}

/**
 * TASK-RUNNER: Run Task wake entry. Bypasses the per-agent heartbeat single-flight gate
 * (agentLocks) — a private chat task must never coalesce behind a heartbeat. It stays bounded
 * the other way round: the task-runner poller gates task runs through the SHARED per-agent
 * run-slot budget (heartbeat + task rows draw on one pool, at most defaultTaskCapPerAgent =
 * min(RUN_TASK_CAP_PER_AGENT, budget-1) tasks — one slot stays reserved for this heartbeat
 * side, S3 #196),
 * so tasks wait when the slots are full instead of stacking a parallel unlimited runner.
 */
export async function startTaskWake(wake: WakeRequest): Promise<WakeResult> {
  try {
    return await runWake(wake, {});
  } catch (err) {
    const errorText = err instanceof Error ? err.message : String(err);
    return { runId: wake.runId ?? '', status: 'failed' as const, errorText };
  }
}

async function runWake(
  wake: WakeRequest,
  opts: { onRunCreated?: (runId: string) => void } = {},
): Promise<WakeResult> {
  const { agentId, companyId, invocationSource, wakeReason, taskId } = wake;
  const tracer = createTraceLogger('wake', {
    agentId,
    companyId,
    taskId,
    wakeReason,
  });

  tracer.info('processing wake', {
    invocationSource,
    apiBase: getInternalApiUrl(),
    wake,
  });

  const agentRecord = await db.query.agents.findFirst({
    where: and(eq(agents.id, agentId), eq(agents.companyId, companyId)),
  });
  if (!agentRecord) throw new Error(`Agent ${agentId} not found`);

  const agentTracer = tracer.child({ agentName: agentRecord.name });

  const company = await db.query.companies.findFirst({ where: eq(companies.id, companyId) });
  if (!company) throw new Error(`Company ${companyId} not found`);

  // #100: register every company secret value (runtimeConfig, adapterConfig, company settings)
  // so a peer's secret is scrubbed from tool text, stored messages, logs, and spans.
  try {
    const peerConfigs = await db
      .select({ runtimeConfig: agents.runtimeConfig, adapterConfig: agents.adapterConfig })
      .from(agents)
      .where(eq(agents.companyId, companyId));
    registerKnownSecretValues(`company:${companyId}`, [
      company.settings,
      ...peerConfigs.flatMap((row) => [row.runtimeConfig, row.adapterConfig]),
    ]);
  } catch (err) {
    agentTracer.warn('known-secret registration failed', {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  if (agentRecord.status !== 'active') {
    agentTracer.warn('skipped: agent not active', { status: agentRecord.status });
    opts.onRunCreated?.('');
    return { runId: '', status: 'skipped', errorText: `agent status ${agentRecord.status}` };
  }
  if (company.status !== 'active') {
    agentTracer.warn('skipped: company not active', { status: company.status });
    opts.onRunCreated?.('');
    return { runId: '', status: 'skipped', errorText: `company status ${company.status}` };
  }
  if (
    isAgentBudgetExceeded(
      agentRecord.spentMonthlyTokens,
      agentRecord.budgetMonthlyTokens,
      agentRecord.runtimeConfig as AgentRuntimeConfig,
    )
  ) {
    agentTracer.warn('skipped: over token budget', {
      spentMonthlyTokens: agentRecord.spentMonthlyTokens,
      budgetMonthlyTokens: agentRecord.budgetMonthlyTokens,
    });
    opts.onRunCreated?.('');
    return { runId: '', status: 'skipped', errorText: 'over token budget' };
  }

  let assignedIssue: Awaited<ReturnType<typeof db.query.issues.findFirst>> | undefined;
  // #275: only task-scoped wakes may be assignee-checked; an approval_resolved taskId is a
  // linked-issue context pointer, not an assignment.
  if (taskId && TASK_SCOPED_WAKE_REASONS.has(wakeReason)) {
    assignedIssue = await db.query.issues.findFirst({ where: eq(issues.id, taskId) });
    agentTracer.info('assignment wake target issue', {
      taskId,
      found: Boolean(assignedIssue),
      identifier: assignedIssue?.identifier,
      title: assignedIssue?.title,
      status: assignedIssue?.status,
      assigneeAgentId: assignedIssue?.assigneeAgentId,
      assigneeMatchesAgent: assignedIssue?.assigneeAgentId === agentId,
    });
  }

  // TASK-RUNNER: the task-runner pre-generates runId so chat_tasks.runner_last_run_id links
  // to exactly this heartbeat_runs row; every other wake mints its own.
  const runId = wake.runId?.trim() || randomUUID();
  const runTracer = agentTracer.child({ runId, taskId });
  const runStartedAt = new Date();

  // PRV-1: honour the company's provider switches. A provider switched off for this company
  // falls back to the company default (activity warning, once per run); with nothing on, the
  // run is created and then failed with a clear message below.
  let providerRow: LlmProvider | null = null;
  let providerFallbackFrom: LlmProvider | null = null;
  let providerUnavailableError: string | null = null;
  if (agentRecord.providerId) {
    try {
      const resolved = await resolveAgentProviderRow(agentRecord, {
        context: 'heartbeat',
        recordWarning: true,
        runId,
      });
      providerRow = resolved.row;
      providerFallbackFrom = resolved.fallbackFrom;
    } catch (err) {
      if (err instanceof Error && err.name === 'NoEnabledLlmProviderError') {
        providerUnavailableError = err.message;
      } else {
        throw err;
      }
    }
  }
  const providerRecord = providerRow ? toLlmProviderRecord(providerRow) : null;
  const providerConfig = resolveModelProviderConfig(
    modelProviderOverridesFromAgent(agentRecord.adapterType, agentRecord.adapterConfig),
    agentRecord.modelId,
    providerRecord,
  );

  // #281: external Hermes bind (adapterConfig.harness === 'hermes'). A malformed bind fails
  // this run LOUDLY below — never a silent fall back to the in-product AgentController harness.
  let hermesBind: HermesHarnessBind | null = null;
  let hermesBindError: string | null = null;
  let hermesCallbackBaseUrl: string | null = null;
  if (isHarnessAdapter(agentRecord.adapterType) && isHermesHarnessBind(agentRecord.adapterConfig)) {
    try {
      hermesBind = parseHermesHarnessBind(agentRecord.adapterConfig);
      hermesCallbackBaseUrl = deriveHermesCallbackBaseUrl(hermesBind.callbackBaseUrl);
    } catch (err) {
      hermesBindError = err instanceof Error ? err.message : String(err);
    }
  }

  // #281 second pack: external OpenCode bind (adapterConfig.harness === 'opencode'). Same
  // loud-fail rule — a malformed OpenCode bind enters NEITHER AgentController NOR Hermes.
  let opencodeBind: OpencodeHarnessBind | null = null;
  let opencodeBindError: string | null = null;
  let opencodeCallbackBaseUrl: string | null = null;
  if (isHarnessAdapter(agentRecord.adapterType) && isOpencodeHarnessBind(agentRecord.adapterConfig)) {
    try {
      opencodeBind = parseOpencodeHarnessBind(agentRecord.adapterConfig);
      opencodeCallbackBaseUrl = deriveOpencodeCallbackBaseUrl(opencodeBind.callbackBaseUrl);
    } catch (err) {
      opencodeBindError = err instanceof Error ? err.message : String(err);
    }
  }

  // WC1–6: wake message built at run start. With the live context on, the header is read from the
  // DB now (fresher than the enqueue-time payload); if that read fails the run continues on the
  // T1-only message (newest-first comments) and logs wake_context_failed.
  const { wakeMessage, wakeContextSnapshot } = await buildRunWakeMessage(wake, {
    agentId,
    companyId,
    agentName: agentRecord.name,
    agentUrlKey: agentRecord.urlKey,
    companySettings: company.settings,
    runStartedAt,
    tracer: agentTracer,
    repo: () => createDrizzleWakeContextRepo({ db, issues, approvals, activityLog, agents }),
  });

  await db.insert(heartbeatRuns).values({
    id: runId,
    agentId,
    companyId,
    invocationSource,
    status: 'running',
    contextSnapshot: {
      wakeReason,
      wakePayloadJson: wake.wakePayloadJson,
      wakeContext: wakeContextSnapshot,
      // TASK-RUNNER: kind + chatTaskId make a Run Task row self-describing in the jobs list.
      kind: wake.kind ?? 'heartbeat',
      chatTaskId: wake.chatTaskId ?? null,
      taskId: wake.taskId,
      agentName: agentRecord.name,
      agentUrlKey: agentRecord.urlKey,
      approvalId: wake.approvalId,
      approvalStatus: wake.approvalStatus,
      approvalNote: wake.approvalNote,
      ...(wake.approvalResponse ? { approvalResponse: wake.approvalResponse } : {}),
      linkedIssueIds: wake.linkedIssueIds,
      ...(wake.resumeOfRunId ? { resumeOfRunId: wake.resumeOfRunId } : {}),
      providerId: providerRow?.id ?? agentRecord.providerId ?? null,
      providerName: providerRow?.name ?? providerConfig.providerName ?? providerConfig.provider,
      ...(providerFallbackFrom
        ? {
            providerFallback: {
              fromProviderId: providerFallbackFrom.id,
              fromProviderName: providerFallbackFrom.name,
              reason: 'disabled_for_company',
            },
          }
        : {}),
      modelId: agentRecord.modelId ?? null,
      // #281: external Hermes runs record the bind mode + phone-home origin on the run row
      // (never the token — the session token lives only in the envelope sent to the harness).
      ...(hermesBind
        ? {
            harness: {
              kind: 'hermes',
              mode: hermesBind.mode,
              callbackBaseUrl: hermesCallbackBaseUrl,
            },
          }
        : opencodeBind
          ? {
              harness: {
                kind: 'opencode',
                mode: opencodeBind.mode,
                callbackBaseUrl: opencodeCallbackBaseUrl,
              },
            }
          : {}),
    },
    startedAt: runStartedAt,
    lastSeenAt: runStartedAt,
  });
  runTracer.info('heartbeat run created');
  opts.onRunCreated?.(runId);

  if (providerUnavailableError) {
    runTracer.warn('failed: no LLM provider enabled for company', { providerId: agentRecord.providerId });
    await recordHeartbeatFailure(runId, providerUnavailableError, companyId, agentId);
    return { runId, status: 'failed', errorText: providerUnavailableError };
  }

  // #281: half-configured Hermes bind → terminal failure, not a silent in-product fallback.
  if (hermesBindError) {
    runTracer.error('failed: invalid Hermes harness bind', { error: hermesBindError });
    await recordHeartbeatFailure(runId, hermesBindError, companyId, agentId);
    return { runId, status: 'failed', errorText: hermesBindError };
  }

  // #281 second pack: same loud-fail rule for a half-configured OpenCode bind.
  if (opencodeBindError) {
    runTracer.error('failed: invalid OpenCode harness bind', { error: opencodeBindError });
    await recordHeartbeatFailure(runId, opencodeBindError, companyId, agentId);
    return { runId, status: 'failed', errorText: opencodeBindError };
  }

  if (assignedIssue && assignedIssue.assigneeAgentId !== agentId) {
    const errorText = `Task ${taskId} is assigned to agent ${assignedIssue.assigneeAgentId}, not ${agentId}`;
    runTracer.warn('skipped: assignee mismatch', {
      taskId,
      expectedAgentId: agentId,
      actualAssigneeAgentId: assignedIssue.assigneeAgentId,
    });
    // #275: a pre-flight guard, not an execution error — the row records `skipped` so log
    // and Jobs status agree.
    await recordHeartbeatSkip(runId, errorText, companyId, agentId);
    return { runId, status: 'skipped', errorText };
  }

  // #110: signed, expiring run token. No secret → fail this run cleanly (never mint unsigned).
  let apiKey: string;
  try {
    apiKey = buildRunScopedApiKey(
      runId,
      agentId,
      companyId,
      (agentRecord.runtimeConfig as AgentRuntimeConfig | null)?.timeout?.heartbeatSec,
    );
  } catch (err) {
    const errorText =
      err instanceof AgentTokenConfigError ? err.message : 'Failed to issue run token';
    runTracer.error('run token not issued', { reason: errorText });
    await recordHeartbeatFailure(runId, errorText, companyId, agentId);
    return { runId, status: 'failed', errorText };
  }
  const liveness = resolveHeartbeatLivenessConfig();
  const staleMs = liveness.staleSec * 1000;
  const runStartedMs = Date.now();
  const abortController = new AbortController();
  
  // Register for operator force-kill
  runAbortControllers.set(runId, abortController);

  // Wall-clock timeout enforcement moved to enforceHeartbeatWallClock (durable path)
  // or harness driveSessionHeadless (harness path)

  // Staleness watchdog (resets on ping)
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  const resetWatchdog = () => {
    if (watchdog) clearTimeout(watchdog);
    watchdog = setTimeout(() => abortController.abort(), staleMs);
  };
  resetWatchdog();

  const pingHeartbeat = () => {
    if (abortController.signal.aborted) return;
    resetWatchdog();
    void db.update(heartbeatRuns)
      .set({ lastSeenAt: new Date() })
      .where(eq(heartbeatRuns.id, runId))
      .catch(() => undefined);
  };

  abortController.signal.addEventListener(
    'abort',
    () => {
      runTracer.warn('wake abort signal fired');
    },
    { once: true },
  );

  pingHeartbeat();
  const pingInterval = setInterval(pingHeartbeat, liveness.pingIntervalMs);

  const issueForTask = taskId
    ? await db.query.issues.findFirst({ where: eq(issues.id, taskId) })
    : undefined;

  const generationOptions = resolveAgentGenerationOptions(agentRecord, providerRecord);

  runTracer.info('invoking wake runtime', {
    adapterType: agentRecord.adapterType,
    modelId: agentRecord.modelId ?? 'unknown',
    provider: providerConfig.provider,
    pingIntervalSec: liveness.pingIntervalMs / 1000,
    staleSec: liveness.staleSec,
    wakeMessagePreview: wakeMessage.slice(0, 400),
  });

  // Persist context budget snapshot early for diagnostics
  await persistContextBudgetSnapshot(runId, agentRecord, generationOptions, runTracer);

  // Wrap agent execution in heartbeat context so fetch wrapper can access runId via AsyncLocalStorage
  return await runWithHeartbeatContext(
    { runId, companyId, agentId },
    async () => {
      try {
        if (isHarnessAdapter(agentRecord.adapterType)) {
          // #281: an external Hermes bind takes the wake instead of the in-product
          // AgentController. The heartbeat envelope ALWAYS carries callbackUrl + session token
          // (buildHermesHeartbeatEnvelope fails closed otherwise).
          // #281 second pack: an external OpenCode bind routes the same way; the three
          // dispatchers are mutually exclusive on the adapterConfig discriminator.
          const harnessResult: HarnessRunResult = hermesBind
            ? await dispatchHermesHeartbeat(
                {
                  wake,
                  wakeMessage,
                  runId,
                  apiKey,
                  goalId: issueForTask?.goalId ?? undefined,
                  projectId: issueForTask?.projectId ?? undefined,
                },
                {
                  bind: hermesBind,
                  callbackBaseUrl: hermesCallbackBaseUrl ?? '',
                  timeoutSec: effectiveHeartbeatTimeoutSec(
                    (agentRecord.runtimeConfig as AgentRuntimeConfig | null)?.timeout?.heartbeatSec,
                  ),
                  abortSignal: abortController.signal,
                },
              )
            : opencodeBind
              ? await dispatchOpencodeHeartbeat(
                  {
                    wake,
                    wakeMessage,
                    runId,
                    apiKey,
                    goalId: issueForTask?.goalId ?? undefined,
                    projectId: issueForTask?.projectId ?? undefined,
                    modelId: agentRecord.modelId ?? null,
                  },
                  {
                    bind: opencodeBind,
                    callbackBaseUrl: opencodeCallbackBaseUrl ?? '',
                    timeoutSec: effectiveHeartbeatTimeoutSec(
                      (agentRecord.runtimeConfig as AgentRuntimeConfig | null)?.timeout?.heartbeatSec,
                    ),
                    abortSignal: abortController.signal,
                  },
                )
              : await runWithHarness(
            agentRecord,
            {
              wake,
              wakeMessage,
              runId,
              apiKey,
              goalId: issueForTask?.goalId ?? undefined,
              projectId: issueForTask?.projectId ?? undefined,
            },
            {
              allowedMcpServerIds: company.allowedMcpServerIds ?? [],
              companySettings: parseCompanySettings(company.settings),
              abortSignal: abortController.signal,
              // TASK-RUNNER: Run Task wakes also get the private chat-task list tools.
              // S243-S2 (#243): 'run-task-wake' picks the wake-aware addMyTask copy — during a
              // Run Task wake the agent EXECUTES the queued work, never re-queues via addMyTask.
              chatTaskTools: wake.kind === 'task' ? ('run-task-wake' as const) : false,
            },
          );

          await logIssueStateAfterRun(runTracer, taskId);

          // Check for failure finishReasons BEFORE parking (timeout, error, max_steps, loop)
          if (
            harnessResult.finishReason === 'timeout' ||
            harnessResult.finishReason === 'error' ||
            harnessResult.finishReason === 'max_steps' ||
            harnessResult.finishReason === 'repeated_tool_loop'
          ) {
            const { staleSec } = resolveHeartbeatLivenessConfig();
            let errorText: string;
            switch (harnessResult.finishReason) {
              case 'timeout':
                // S331-4: append the adapter's REDACTED detail (wall-clock / abort cause) so the
                // stored row is not just the stale-heartbeat boilerplate.
                errorText = harnessErrorTextWithDetail(heartbeatStaleErrorText(staleSec), harnessResult.detail);
                break;
              case 'max_steps':
                errorText = 'Heartbeat exceeded maxSteps limit';
                break;
              case 'repeated_tool_loop':
                errorText = 'Repeated tool loop detected';
                break;
              default:
                // S331-4: exit code / HTTP status / JSON-RPC message live on `detail` — surface
                // them (sanitized, capped) instead of dropping them from the returned status.
                errorText = harnessErrorTextWithDetail('Harness run failed', harnessResult.detail);
                break;
            }
            // Record failure without parking (leave issue in_progress with checkout lock)
            await recordHarnessResult(runId, agentRecord, companyId, providerConfig.provider, harnessResult);
            return { runId, status: 'failed', errorText };
          }

          // Check for truncated generation (finishReason: length) BEFORE parking.
          // Harness also emits observability events that may show truncation.
          // #281: an external Hermes/OpenCode dispatch writes no Mastra spans, so the span scan is
          // in-product-only work — skip it for external harness runs (usage/truncation reporting
          // over the callback is a later pack).
          if (!hermesBind && !opencodeBind) {
            const { detectTruncatedGeneration } = await import('@tourbillon/db');
            const truncationCheck = await detectTruncatedGeneration(runId);
            if (truncationCheck.truncated) {
              runTracer.error('harness wake truncated', {
                finishReason: truncationCheck.finishReason,
                errorText: truncationCheck.errorText,
              });
              // Record as error without parking
              await db.update(heartbeatRuns)
                .set({
                  status: 'failed',
                  finishedAt: new Date(),
                  errorText: truncationCheck.errorText,
                  traceId: harnessResult.traceId ?? undefined,
                  harnessRunId: harnessResult.harnessRunId ?? undefined,
                })
                .where(eq(heartbeatRuns.id, runId));
              return { runId, status: 'failed', errorText: truncationCheck.errorText };
            }
          }

          // Only park if run completed successfully (no failure, no truncation)
          await parkNoProgressIssue(runId, runTracer, agentRecord.id, companyId, taskId);

          await recordHarnessResult(
            runId,
            agentRecord,
            companyId,
            providerConfig.provider,
            harnessResult,
          );

          runTracer.info('harness wake succeeded', {
            finishReason: harnessResult.finishReason,
            traceId: harnessResult.traceId,
          });
          return harnessWakeSuccess(runId, harnessResult);
        }

        const durable = await runDurableAgentWake({
          agentRecord,
          wake,
          runId,
          runTracer,
          apiKey,
          wakeMessage,
          abortController,
          taskId,
          issueForTask,
          providerConfig,
          companyId,
          generationOptions,
        });
        return durableWakeSuccess(runId, durable);
      } catch (err) {
        const errorText = resolveHeartbeatFailureError(
          err,
          abortController.signal.aborted,
          abortController.signal.reason,
        );
        runTracer.error('wake run failed', {
          error: errorText,
          aborted: abortController.signal.aborted,
          durationMs: Date.now() - runStartedMs,
        });
        
        // Skip parking on truncated generation (durable path fail-without-park)
        const isTruncation = err instanceof TruncatedGenerationError;
        if (!isTruncation) {
          await parkNoProgressIssue(runId, runTracer, agentId, companyId, taskId);
        } else {
          runTracer.info('skipping park for truncated generation', { runId, taskId });
        }
        
        await recordHeartbeatFailure(runId, errorText, companyId, agentId);
        return { runId, status: 'failed', errorText };
      } finally {
        if (watchdog) clearTimeout(watchdog);
        clearInterval(pingInterval);
        runAbortControllers.delete(runId);
      }
    }
  );
}

/**
 * Enforce wall-clock timeout from agent config and race stream with abort.
 * 
 * This function:
 * 1. Reads timeout.heartbeatSec from runtimeConfig (default 300; <=0 or >23h capped at 23h)
 * 2. Registers abortController in runAbortControllers map (for forceKillHeartbeat)
 * 3. Arms wall-clock timer that aborts with timeout error
 * 4. Races stream with abort signal and tripwire
 * 5. Clears timer and unregisters controller in finally
 * 
 * Exported for testing. Tests MUST call this function to hang production timeout path.
 * Deleting the timer or default 300 from this function WILL fail tests.
 */
export async function enforceHeartbeatWallClock<T extends { runId: string; output: { text: Promise<string> }; cleanup: () => void }>(params: {
  runId: string;
  runtimeConfig: AgentRuntimeConfig;
  abortController: AbortController;
  streamFn: () => Promise<T>;
  tripwireDetector: TripwireDetector;
  onStreamResult?: (stream: T) => void;
}): Promise<{ runId: string; timeoutSec: number; outputText?: string }> {
  const { runId, runtimeConfig, abortController, streamFn, tripwireDetector, onStreamResult } = params;
  
  // Read timeout from agent config (default 300s if unset; <=0 or >23h capped at 23h)
  const timeoutSec = effectiveHeartbeatTimeoutSec(runtimeConfig.timeout?.heartbeatSec);
  
  // Register for operator force-kill (same map forceKillHeartbeat reads)
  runAbortControllers.set(runId, abortController);
  
  // Arm wall-clock timer - aborts with timeout error when time expires
  let wallClockTimer: ReturnType<typeof setTimeout> | undefined;
  if (timeoutSec > 0) {
    wallClockTimer = setTimeout(() => {
      abortController.abort(new Error(`Heartbeat exceeded wall-clock timeout of ${timeoutSec}s`));
    }, timeoutSec * 1000);
  }
  
  try {
    const result = await raceStreamWithAbort({
      streamFn,
      abortSignal: abortController.signal,
      tripwireDetector,
      onStreamResult,
    });
    return { ...result, timeoutSec };
  } finally {
    if (wallClockTimer) clearTimeout(wallClockTimer);
    runAbortControllers.delete(runId);
  }
}

/**
 * Race a stream call with abort signal and tripwire detector.
 * This is the core timeout enforcement: Promise.race stops waiting for hung stream.
 * 
 * Exported for testing. Tests MUST call this function, not reimplement Promise.race.
 * If Promise.race is deleted from this function, tests will fail.
 */
export async function raceStreamWithAbort<T extends { runId: string; output: { text: Promise<string> }; cleanup: () => void }>(params: {
  streamFn: () => Promise<T>;
  abortSignal: AbortSignal;
  tripwireDetector: TripwireDetector;
  onStreamResult?: (stream: T) => void;
}): Promise<{ runId: string; outputText?: string }> {
  const { streamFn, abortSignal, tripwireDetector, onStreamResult } = params;
  
  let streamResult: T | undefined;
  let outputText: string | undefined;
  
  const tripwirePromise = new Promise<never>((_, reject) => {
    tripwireDetector.once('tripwire', (errorText: string) => {
      reject(new Error(errorText));
    });
  });
  
  // Abort promise: rejects when abort signal fires
  // If abortSignal.reason is set (e.g., from abortController.abort(error)), use it
  const abortPromise = new Promise<never>((_, reject) => {
    if (abortSignal.aborted) {
      reject(abortSignal.reason || heartbeatAbortedError());
      return;
    }
    const abortHandler = () => {
      streamResult?.cleanup();
      reject(abortSignal.reason || heartbeatAbortedError());
    };
    abortSignal.addEventListener('abort', abortHandler, { once: true });
  });
  
  try {
    // CRITICAL: Promise.race stops waiting for hung stream when abort fires
    // If this race is deleted, tests will fail (hung stream waits indefinitely)
    await Promise.race([
      (async () => {
        const streamed = await streamFn();
        streamResult = streamed;
        
        if (onStreamResult) {
          onStreamResult(streamed);
        }
        
        // Check if tripwire fired during stream (before listener was ready)
        const earlyError = tripwireDetector.getErrorText();
        if (earlyError) {
          throw new Error(earlyError);
        }
        
        // Set traceId for future events
        tripwireDetector.setTraceId(streamed.runId);
        
        // Race output.text with abort and tripwire
        // CRITICAL: This race stops waiting for hung output.text
        const raced = await Promise.race([
          streamed.output.text,
          tripwirePromise,
          abortPromise,
        ]);
        if (typeof raced === 'string' && raced.trim()) outputText = raced;
        
        streamed.cleanup();
        streamResult = undefined;
      })(),
      tripwirePromise,
      abortPromise,
    ]);
    
    return { runId: streamResult?.runId ?? 'unknown', ...(outputText ? { outputText } : {}) };
  } catch (err) {
    streamResult?.cleanup();
    streamResult = undefined;
    throw err;
  }
}

async function recordHarnessResult(
  runId: string,
  agentRecord: AgentRecord,
  companyId: string,
  provider: string,
  result: HarnessRunResult,
): Promise<void> {
  if (result.finishReason === 'suspended') {
    await db.update(heartbeatRuns)
      .set({
        status: 'succeeded',
        finishedAt: new Date(),
        errorText: null,
        traceId: result.traceId ?? undefined,
        harnessRunId: result.harnessRunId ?? undefined,
      })
      .where(eq(heartbeatRuns.id, runId));

    if (isMastraTracingEnabled()) {
      await flushObservability();
    }
    return;
  }

  if (result.finishReason === 'timeout') {
    const { staleSec } = resolveHeartbeatLivenessConfig();
    // S331-4: keep the stale boilerplate as the prefix but surface the adapter detail too.
    await recordHeartbeatFailure(
      runId,
      harnessErrorTextWithDetail(heartbeatStaleErrorText(staleSec), result.detail),
      companyId,
      agentRecord.id,
    );
    return;
  }

  if (result.finishReason === 'error') {
    // S331-4: the adapters report the real cause (exit code / HTTP status / JSON-RPC message)
    // on `detail` — persist it (sanitized + capped), not just the static sentence.
    await recordHeartbeatFailure(
      runId,
      harnessErrorTextWithDetail('Harness run failed', result.detail),
      companyId,
      agentRecord.id,
    );
    return;
  }

  if (result.finishReason === 'max_steps') {
    await recordHeartbeatFailure(runId, 'Heartbeat exceeded maxSteps limit', companyId, agentRecord.id);
    return;
  }

  if (result.finishReason === 'repeated_tool_loop') {
    await recordHeartbeatFailure(runId, 'Repeated tool loop detected', companyId, agentRecord.id);
    return;
  }

  await recordHeartbeatSuccess(runId, agentRecord, companyId, provider, {
    inputTokens: result.inputTokens,
    outputTokens: result.outputTokens,
    traceId: result.traceId,
  });
}

export async function runDurableAgentWake(params: {
  agentRecord: AgentRecord;
  wake: WakeRequest;
  runId: string;
  runTracer: WakeTracer;
  apiKey: string;
  wakeMessage: string;
  abortController: AbortController;
  taskId?: string;
  issueForTask: Awaited<ReturnType<typeof db.query.issues.findFirst>> | undefined;
  providerConfig: ReturnType<typeof resolveModelProviderConfig>;
  companyId: string;
  generationOptions?: AgentGenerationOptions;
}): Promise<{ outputText?: string }> {
  const {
    agentRecord,
    wake,
    runId,
    runTracer,
    apiKey,
    wakeMessage,
    abortController,
    taskId,
    issueForTask,
    providerConfig,
    companyId,
    generationOptions,
  } = params;

  const company = await db.query.companies.findFirst({ where: eq(companies.id, companyId) });
  const runtimeConfig = agentRecord.runtimeConfig as AgentRuntimeConfig;
  const companySettings = parseCompanySettings(company?.settings);
  const maxSteps = runtimeConfig.heartbeat?.maxSteps ?? 30;
  const durableAgent = await createDurableAgentWithSkills(agentRecord, {
    allowedMcpServerIds: company?.allowedMcpServerIds ?? [],
    companySettings,
    maxSteps,
    // TASK-RUNNER: a Run Task additionally gets the private chat-task list tools (to park or
    // complete itself); a Run Heartbeat never does (chat-only invariant — chat-controller.test).
    // S243-S2 (#243): 'run-task-wake' → wake-aware addMyTask copy (execute, do not re-queue).
    chatTaskTools: params.wake.kind === 'task' ? ('run-task-wake' as const) : false,
  });

  const runtimeContext = createHeartbeatRuntimeContext({
    apiKey,
    runId,
    agentId: agentRecord.id,
    companyId,
    taskId,
    goalId: issueForTask?.goalId ?? undefined,
    projectId: issueForTask?.projectId ?? undefined,
    jobId: runId,
    agentRuntimeConfig: agentRecord.runtimeConfig as AgentRuntimeConfig,
    agentAdapterConfig: agentRecord.adapterConfig,
  });

  // Product lock: all non-chat wakes start with empty context (no prior thread history).
  // Clear all thread types (idle, inbox, issue) before each heartbeat wake.
  // OM may still run on the current wake, but it will not load prior wake transcripts.
  // Never resume prior runs for heartbeat wakes.
  await clearAllHeartbeatThreads(companyId, agentRecord.id, taskId);
  runTracer.info('cleared all heartbeat threads for empty-context wake');

  // Build memory keys with a FRESH per-wake thread so OM can observe this wake only.
  // Do not reuse idle/issue/inbox threads — use hb-${runId} instead.
  const memoryKeys = buildHeartbeatMemoryKeys({
    companyId,
    agentId: agentRecord.id,
    issueId: undefined, // Do not use issue thread
    goalId: issueForTask?.goalId ?? undefined,
    projectId: issueForTask?.projectId ?? undefined,
    useIdleThread: false, // Do not use idle thread
  });
  // Override thread with fresh per-wake ID (OM processor requires a threadId)
  memoryKeys.thread = `hb-${runId}`;
  
  runTracer.info('wake memory', {
    freshThread: memoryKeys.thread,
    resource: memoryKeys.resource,
  });

  const tracingOptions = buildHeartbeatTracingOptions({
    companyId,
    agentId: agentRecord.id,
    agentUrlKey: agentRecord.urlKey,
    wakeReason: wake.wakeReason,
    heartbeatRunId: runId,
    issueId: taskId,
    goalId: issueForTask?.goalId ?? undefined,
    projectId: issueForTask?.projectId ?? undefined,
  });

  let inputTokens = 0;
  let outputTokens = 0;
  let traceId: string | undefined;
  let durableRunId: string | undefined;
  let streamResult: { cleanup: () => void } | undefined;
  let outputText: string | undefined;

  // Create per-wake tripwire detector armed with heartbeat runId BEFORE stream/observe
  // Filter by heartbeatRunId from construction (no "accept any" fallback - prevents collision)
  const detector = new TripwireDetector(runId);
  tripwireDetectorRegistry.register(detector);

  // The tripwire listener lives in raceStreamWithAbort (armed before streamFn runs, via
  // enforceHeartbeatWallClock). S316-S4: the dead outer `tripwirePromise` that sat here was never
  // awaited, so a fired tripwire left it as an unhandled rejection.

  try {
    // Call production wall-clock enforcement (reads timeout.heartbeatSec ?? 300)
    const result = await enforceHeartbeatWallClock({
      runId,
      runtimeConfig,
      abortController,
      streamFn: async () => {
        return await durableAgent.stream(wakeMessage, {
          requestContext: runtimeContext,
          maxSteps,
          // Fresh thread per wake — OM processor requires a threadId
          memory: {
            resource: memoryKeys.resource,
            thread: memoryKeys.thread,
          },
          ...toMastraCallOptions(generationOptions ?? {}),
          ...(tracingOptions ? { tracingOptions } : {}),
          abortSignal: abortController.signal,
          onFinish: (result) => {
            const usage = (result.totalUsage ?? result.usage) as {
              inputTokens?: number;
              outputTokens?: number;
              promptTokens?: number;
              completionTokens?: number;
            } | undefined;
            inputTokens = usage?.inputTokens ?? usage?.promptTokens ?? 0;
            outputTokens = usage?.outputTokens ?? usage?.completionTokens ?? 0;
          },
        } as NonNullable<Parameters<typeof durableAgent.stream>[1]> & { abortSignal: AbortSignal });
      },
      tripwireDetector: detector,
      onStreamResult: (streamed) => {
        streamResult = streamed;
        durableRunId = streamed.runId;
        traceId = streamed.runId;
      },
    });
    
    runTracer.info('wall-clock timeout enforced', { timeoutSec: result.timeoutSec });
    durableRunId = result.runId;
    traceId = result.runId;
    outputText = result.outputText;
  } catch (err) {
    streamResult?.cleanup();
    streamResult = undefined;
    
    // Transfer error details from requestKey to runId registry
    // Fetch wrapper stores by requestKey (before SPAN_ENDED); we re-store by runId
    // so exporter can find using span metadata (doesn't need __firstFrameRequestKey from errorInfo)
    if (err && typeof err === 'object') {
      const apiError = err as Record<string, unknown>;
      
      // Read requestKey from raw error object (not from errorInfo - Mastra doesn't copy it)
      const requestKey = '__firstFrameRequestKey' in apiError 
        ? (typeof apiError.__firstFrameRequestKey === 'string' ? apiError.__firstFrameRequestKey : undefined)
        : undefined;
      
      if (requestKey) {
        
        // Look up by requestKey and re-store by runId
        const details = consumeApiErrorDetailsByRequestKey(requestKey);
        if (details) {
          storeApiErrorDetails(runId, {
            statusCode: details.statusCode,
            url: details.url,
            responseBody: details.responseBody,
            data: details.data,
            firstFrameRequestKey: requestKey,
          });
        }
      } else if (apiError.statusCode !== undefined || apiError.url !== undefined || apiError.responseBody !== undefined) {
        // Fallback: store directly from error object if no requestKey
        
        storeApiErrorDetails(runId, {
          statusCode: typeof apiError.statusCode === 'number' ? apiError.statusCode : undefined,
          url: typeof apiError.url === 'string' ? apiError.url : undefined,
          responseBody: typeof apiError.responseBody === 'string' 
            ? apiError.responseBody.slice(0, 2000) 
            : undefined,
          data: apiError.data,
          firstFrameRequestKey: undefined,
        });
      }
    }
    
    if (abortController.signal.aborted || isAbortLikeError(err)) {
      throw heartbeatAbortedError();
    }
    throw err;
  } finally {
    // All exit paths (success, error, timeout-abort, tripwire) release the
    // per-wake workspace here: nothing downstream reads sandbox files after
    // the stream, and a socket-only release does not count as workspace data.
    // DurableAgent.getWorkspace delegates to the wrapped Agent, so this
    // reaches the same code-execution workspace (and its EgressProxy sockets)
    // without a second factory resolve.
    // Also closes the `browser` toolset's Chromium (bounded, best-effort).
    await releaseWakeResources(durableAgent);
    tripwireDetectorRegistry.unregister(detector);
    detector.clear();
  }

  if (durableRunId) {
    await persistDurableRunId(runId, durableRunId);
  }

  await logIssueStateAfterRun(runTracer, taskId);

  // Check for truncated generation (finishReason: length) BEFORE parking.
  // Throw TruncatedGenerationError so outer catch can skip parking.
  const { detectTruncatedGeneration } = await import('@tourbillon/db');
  const truncationCheck = await detectTruncatedGeneration(runId);
  if (truncationCheck.truncated) {
    runTracer.error('durable agent wake truncated', {
      finishReason: truncationCheck.finishReason,
      errorText: truncationCheck.errorText,
    });
    throw new TruncatedGenerationError(truncationCheck.errorText);
  }

  // Only check for parking if generation completed successfully (not truncated)
  await parkNoProgressIssue(runId, runTracer, agentRecord.id, companyId, taskId);

  await recordHeartbeatSuccess(runId, agentRecord, companyId, providerConfig.provider, {
    inputTokens,
    outputTokens,
    traceId,
  });

  runTracer.info('durable agent wake succeeded', { traceId, durableRunId });
  return outputText ? { outputText } : {};
}

async function logIssueStateAfterRun(runTracer: WakeTracer, taskId?: string): Promise<void> {
  if (!taskId) return;
  const issueAfter = await db.query.issues.findFirst({ where: eq(issues.id, taskId) });
  runTracer.info('issue state after wake', {
    taskId,
    found: Boolean(issueAfter),
    status: issueAfter?.status,
    checkoutRunId: issueAfter?.checkoutRunId,
    updatedAt: issueAfter?.updatedAt?.toISOString(),
  });
}

async function parkNoProgressIssue(
  runId: string,
  runTracer: WakeTracer,
  agentId: string,
  companyId: string,
  taskId?: string,
): Promise<void> {
  const issueToCheck = await findIssueToPark(runId, agentId, companyId, taskId);

  if (!issueToCheck) {
    runTracer.info('park check: no issue to check', { taskId, hadCheckout: !taskId });
    return;
  }

  // Only park if still in_progress and locked by this run
  if (!shouldParkIssue(issueToCheck, runId)) {
    runTracer.info('park check: skipped — status or lock changed', {
      issueId: issueToCheck.id,
      status: issueToCheck.status,
      checkoutRunId: issueToCheck.checkoutRunId,
    });
    return;
  }

  // Check for material work: updateIssue calls (status/comment), subtasks
  const materialWork = await hasMaterialWork(issueToCheck, runId);

  if (materialWork) {
    runTracer.info('park check: skipped — material work detected', {
      issueId: issueToCheck.id,
    });
    return;
  }

  // No material work: park the issue
  runTracer.warn('parking no-progress issue', {
    issueId: issueToCheck.id,
    identifier: issueToCheck.identifier,
    title: issueToCheck.title,
  });

  await db.transaction(async (tx) => {
    await tx
      .update(issues)
      .set({
        status: 'todo',
        checkoutRunId: null,
        executionLockedAt: null,
        executionAgentNameKey: null,
        updatedAt: new Date(),
      })
      .where(eq(issues.id, issueToCheck.id));

    await tx.insert(activityLog).values({
      companyId: issueToCheck.companyId,
      actorType: 'system',
      actorId: 'wake-runner',
      action: 'issue.updated',
      entityType: 'issue',
      entityId: issueToCheck.id,
      details: {
        runId,
        previousStatus: 'in_progress',
        newStatus: 'todo',
        comment: '⏸️ Parked: no material progress after checkout. Higher-priority work may now proceed.',
        reason: 'auto_park_no_progress',
      },
    });
  });
}

/**
 * #110: HMAC-signed run token (TOURBILLON_AGENT_TOKEN_SECRET) with exp = run wall-clock timeout
 * + grace. The web app also requires the run to still be 'running' in heartbeat_runs.
 * Throws AgentTokenConfigError when the secret is not configured. Never log the result.
 */
export function buildRunScopedApiKey(
  runId: string,
  agentId: string,
  companyId: string,
  timeoutSec?: unknown,
): string {
  return mintRunToken({ runId, agentId, companyId }, runTokenTtlSec(timeoutSec));
}

/** Mark abandoned running rows as failed (DB-only stale sweep). */
export async function sweepStaleHeartbeatRuns(): Promise<number> {
  const { staleSec } = resolveHeartbeatLivenessConfig();
  const cutoff = new Date(Date.now() - staleSec * 1000);
  const stale = await db
    .update(heartbeatRuns)
    .set({
      status: 'failed',
      finishedAt: new Date(),
      errorText: heartbeatStaleErrorText(staleSec),
    })
    .where(and(eq(heartbeatRuns.status, 'running'), lt(heartbeatRuns.lastSeenAt, cutoff)))
    .returning({ id: heartbeatRuns.id });
  return stale.length;
}

export interface ForceKillResult {
  success: boolean;
  hadController: boolean;
  errorText?: string;
}

/**
 * Force-kill a running heartbeat by operator action.
 * Aborts the in-flight controller (if present), persists terminal status, and releases checkout lock.
 */
export async function forceKillHeartbeat(runId: string, companyId: string): Promise<ForceKillResult> {
  const run = await db.query.heartbeatRuns.findFirst({
    where: and(eq(heartbeatRuns.id, runId), eq(heartbeatRuns.companyId, companyId)),
  });

  if (!run) {
    return { success: false, hadController: false, errorText: 'Run not found' };
  }

  // Do not rewrite a finished run (only queued/running can be killed)
  if (!canForceKillHeartbeat(run.status)) {
    return { success: false, hadController: false, errorText: 'Run already finished' };
  }

  const controller = runAbortControllers.get(runId);
  const hadController = Boolean(controller);

  // Abort the signal with operator kill reason if controller is present
  if (controller) {
    controller.abort(operatorForceKillError());
    runAbortControllers.delete(runId);
  }

  // Persist terminal status regardless of whether controller was present
  await db.update(heartbeatRuns)
    .set({
      status: 'failed',
      finishedAt: new Date(),
      errorText: OPERATOR_FORCE_KILL_REASON,
    })
    .where(eq(heartbeatRuns.id, runId));

  // Release checkout lock if any
  const { releaseStaleCheckoutLocksForRun } = await import('@tourbillon/db');
  await releaseStaleCheckoutLocksForRun(runId);

  // Publish update
  await publishHeartbeatRunUpdate(companyId, runId, 'failed', run.agentId);

  return { success: true, hadController };
}
