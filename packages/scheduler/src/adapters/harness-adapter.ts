import type { Agent as AgentRecord } from '@tourbillon/db';
import {
  createHeartbeatRuntimeContext,
  buildControllerCwd,
  createTourbillonController,
  ensureControllerThread,
  clearAllHeartbeatThreads,
  type AgentControllerEvent,
  CONTROLLER_THREAD_MESSAGE_CAP,
  persistHarnessRunId,
  writeHarnessObservabilityEvent,
  type HarnessObservabilityContext,
  buildHeartbeatTracingOptions,
  createHeartbeatTraceId,
  TripwireDetector,
  destroyCodeExecutionWorkspace,
} from '@tourbillon/mastra';
import type { HeartbeatJobData, AgentRuntimeConfig } from '@tourbillon/shared';
import {
  buildWakeMessage,
  effectiveHeartbeatTimeoutSec,
  isHarnessAdapter,
  isMastraTracingEnabled,
  isObservabilityEnabled,
  type CompanySettings,
} from '@tourbillon/shared';
import { driveSessionHeadless } from '../harness-session-drive';
import { assistantTextFromControllerEvent } from '../task-result-text';

/**
 * PTTP-4: keep the latest assistant text from a harness controller event.
 * `runWithHarness` calls this on every event; wake-runner-369 calls it directly (P25).
 */
export function rememberHarnessAssistantText(
  text: string | undefined,
  current: string | undefined,
): string | undefined {
  let assistantOutput = current;
    if (text) assistantOutput = text;
  return assistantOutput;
}

export interface HarnessRunContext {
  wake: HeartbeatJobData;
  /** Message built at run start by wake-runner (WC1–6); rebuilt from `wake` when absent. */
  wakeMessage?: string;
  runId: string;
  apiKey: string;
  goalId?: string;
  projectId?: string;
}

export interface HarnessRunResult {
  threadId: string;
  harnessRunId?: string;
  inputTokens: number;
  outputTokens: number;
  finishReason: 'complete' | 'suspended' | 'error' | 'timeout' | 'max_steps' | 'repeated_tool_loop';
  suspendedToolCallId?: string;
  traceId?: string;
  /**
   * S331-4 (#331): short operator-facing failure cause from the external Hermes/OpenCode
   * adapters (command exit code, gateway HTTP status, JSON-RPC message). Never a token;
   * wake-runner sanitizes + caps it before persisting to heartbeat_runs.errorText.
   */
  detail?: string;
  /** PTTP-4 (#369): the assistant's final text, when a controller message carried one. */
  outputText?: string;
}

/**
 * Drive a headless AgentController Session for a harness_local heartbeat.
 * Wire names (`runWithHarness`, `harnessRunId`) stay for Phase 1 compatibility.
 */
export async function runWithHarness(
  agentRecord: AgentRecord,
  context: HarnessRunContext,
  options: {
    allowedMcpServerIds: string[];
    companySettings?: CompanySettings | null;
    abortSignal?: AbortSignal;
    /**
     * TASK-RUNNER: Run Task wakes also get the private chat-task list tools.
     * S243-S2 (#243): 'run-task-wake' selects the wake-aware addMyTask copy (execute the queued
     * work — do not re-queue via addMyTask).
     */
    chatTaskTools?: boolean | 'run-task-wake';
  },
): Promise<HarnessRunResult> {
  if (!isHarnessAdapter(agentRecord.adapterType)) {
    throw new Error(`Agent ${agentRecord.id} is not configured for harness execution`);
  }

  const { wake, runId, apiKey, goalId, projectId } = context;
  const taskId = wake.taskId;
  const cwd = await buildControllerCwd(agentRecord, taskId);

  const controller = await createTourbillonController(agentRecord, {
    allowedMcpServerIds: options.allowedMcpServerIds,
    companySettings: options.companySettings ?? null,
    cwd,
    chatTaskTools: options.chatTaskTools ?? false,
  });

  await controller.init();

  // Product lock: all non-chat wakes start with empty context (no prior thread history).
  // Clear all thread types before each heartbeat wake. Never resume prior runs.
  await clearAllHeartbeatThreads(agentRecord.companyId, agentRecord.id, taskId);
  
  // Create a fresh thread ID for this wake. Do not reuse issue threads across heartbeats.
  const threadId = `hb-${runId}${taskId ? `-issue-${taskId}` : ''}`;

  const session = await controller.createSession({
    resourceId: `company-${agentRecord.companyId}`,
    id: `hb-${runId}`,
    ownerId: agentRecord.id,
  });
  await ensureControllerThread(session, threadId);

  const runtimeContext = createHeartbeatRuntimeContext({
    apiKey,
    runId,
    agentId: agentRecord.id,
    companyId: agentRecord.companyId,
    taskId,
    goalId,
    projectId,
    jobId: runId,
    agentRuntimeConfig: agentRecord.runtimeConfig as AgentRuntimeConfig,
    agentAdapterConfig: agentRecord.adapterConfig,
  });

  // Hex-only id so harness UI events and Mastra/Phoenix spans share one trace.
  const traceId = createHeartbeatTraceId();
  const tracingOptions = buildHeartbeatTracingOptions({
    companyId: agentRecord.companyId,
    agentId: agentRecord.id,
    agentUrlKey: agentRecord.urlKey,
    wakeReason: wake.wakeReason,
    heartbeatRunId: runId,
    issueId: taskId,
    goalId,
    projectId,
    traceId,
  });

  const toolCallNames = new Map<string, string>();
  const observabilityCtx: HarnessObservabilityContext | null = isObservabilityEnabled()
    ? {
        companyId: agentRecord.companyId,
        agentId: agentRecord.id,
        issueId: taskId,
        goalId,
        projectId,
        heartbeatRunId: runId,
        jobId: runId,
        traceId,
        toolCallNames,
      }
    : null;

  let harnessRunIdWritten = false;
  let assistantOutput: string | undefined;
  const onEvent = (event: AgentControllerEvent) => {
    assistantOutput = rememberHarnessAssistantText(assistantTextFromControllerEvent(event), assistantOutput);
    const currentRunId = session.getCurrentRunId();
    if (currentRunId && !harnessRunIdWritten) {
      harnessRunIdWritten = true;
      void persistHarnessRunId(runId, currentRunId, threadId);
    }
    if (observabilityCtx) {
      writeHarnessObservabilityEvent(observabilityCtx, event);
    }
  };

  const runtimeConfig = agentRecord.runtimeConfig as AgentRuntimeConfig;
  const maxSteps = runtimeConfig.heartbeat?.maxSteps ?? 30;
  // Default 300s if unset; <=0 (no limit) or >23h capped at 23h so every run has a wall clock.
  const timeoutSec = effectiveHeartbeatTimeoutSec(runtimeConfig.timeout?.heartbeatSec);

  // Create per-wake tripwire detector armed with heartbeat runId BEFORE driveSessionHeadless
  // Filter by heartbeatRunId from construction (no "accept any" fallback - prevents collision)
  const tripwireDetector = new TripwireDetector(runId);

  try {
    const result = await driveSessionHeadless(
      session,
      context.wakeMessage ?? buildWakeMessage(wake),
      runtimeContext,
      onEvent,
      options.abortSignal,
      tracingOptions,
      undefined,
      maxSteps,
      timeoutSec,
      tripwireDetector,
    );

    const harnessRunId = session.getCurrentRunId() ?? undefined;
    if (harnessRunId) {
      await persistHarnessRunId(runId, harnessRunId, threadId);
    }

    const resolvedTraceId =
      (isMastraTracingEnabled() ? session.run.getTraceId() : null) ?? traceId;

    return {
      ...result,
      threadId,
      harnessRunId,
      traceId: resolvedTraceId,
      ...(assistantOutput ? { outputText: assistantOutput } : {}),
    };
  } finally {
    // controller.destroy() only stops interval timers — it never destroys the
    // backing Agent's workspace nor the session's resolved workspace, so the
    // egress-proxy unix sockets bound per wake would leak. Release every
    // distinct live sandbox reachable from this wake before deleting the
    // session (a session destroyed during its own teardown may already be
    // gone from the controller's registry).
    try {
      const candidates = new Set<unknown>();
      const controllerWs = controller.getWorkspace?.();
      if (controllerWs) candidates.add(controllerWs);
      const backingAgent = (controller as unknown as {
        getAgent?: () => { getWorkspace?: (options?: unknown) => Promise<unknown> };
      }).getAgent?.();
      const backingWs = await backingAgent?.getWorkspace?.();
      if (backingWs) candidates.add(backingWs);
      const sessionWs = session.getWorkspace?.();
      if (sessionWs) candidates.add(sessionWs);
      for (const workspace of candidates) {
        await destroyCodeExecutionWorkspace(workspace as never).catch(() => undefined);
      }
    } catch {
      /* teardown is best-effort; never mask the original wake error */
    }
    await controller.destroy().catch(() => undefined);
  }
}

/** Limit message history when listing threads (controller storage cap). */
export function harnessMessageLimit(): number {
  return CONTROLLER_THREAD_MESSAGE_CAP;
}

export { driveSessionHeadless, isHarnessProgressEvent, tripwireErrorFromUnknown } from '../harness-session-drive';
