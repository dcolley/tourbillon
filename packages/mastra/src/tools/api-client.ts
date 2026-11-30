import { RequestContext } from '@mastra/core/request-context';
import { formatTrace, safeJson, type AgentRuntimeConfig, type TraceContext } from '@tourbillon/shared';
import { redactOutboundSecrets, registerKnownSecretValues } from '../observability/secret-value-redaction';

export function getInternalApiUrl(): string {
  return process.env.INTERNAL_API_URL ?? 'http://localhost:3000';
}

export interface HeartbeatRuntimeValues {
  apiKey: string
  runId: string;
  agentId: string;
  companyId: string;
  taskId?: string;
  goalId?: string;
  projectId?: string;
  jobId?: string;
  /** Chat (TASK-1): the Mastra thread this turn runs on (chat_tasks.source_thread_id audit). */
  threadId?: string;
  /** Chat (TASK-1): the board user who sent the chat turn, best-effort (null when anonymous). */
  requestingUserId?: string;
  requestingUserDisplayName?: string;
  agentRuntimeConfig?: AgentRuntimeConfig;
  /** Harness bind / provider override. Registered for value-scrub; never copied onto the request context. */
  agentAdapterConfig?: unknown;
}

export interface ToolRuntimeContext extends TraceContext {
  apiKey?: string;
  goalId?: string;
  projectId?: string;
  threadId?: string;
  requestingUserId?: string;
  requestingUserDisplayName?: string;
}

export function createHeartbeatRuntimeContext(
  values: HeartbeatRuntimeValues
): RequestContext<HeartbeatRuntimeValues> {
  const requestContext = new RequestContext<HeartbeatRuntimeValues>();
  requestContext.set('apiKey', values.apiKey);
  requestContext.set('runId', values.runId);
  requestContext.set('agentId', values.agentId);
  requestContext.set('companyId', values.companyId);
  if (values.taskId) requestContext.set('taskId', values.taskId);
  if (values.goalId) requestContext.set('goalId', values.goalId);
  if (values.projectId) requestContext.set('projectId', values.projectId);
  if (values.jobId) requestContext.set('jobId', values.jobId);
  if (values.threadId) requestContext.set('threadId', values.threadId);
  if (values.requestingUserId) requestContext.set('requestingUserId', values.requestingUserId);
  if (values.requestingUserDisplayName) requestContext.set('requestingUserDisplayName', values.requestingUserDisplayName);
  if (values.agentRuntimeConfig) {
    requestContext.set('agentRuntimeConfig', values.agentRuntimeConfig);
  }
  if (values.agentRuntimeConfig || values.agentAdapterConfig) {
    // #100: every run (heartbeat, harness, chat) builds its context here, so the running
    // agent's own secret values — runtime secrets and adapter tokens — are known to the scrub.
    registerKnownSecretValues(`agent:${values.agentId}`, [
      values.agentRuntimeConfig,
      values.agentAdapterConfig,
    ]);
  }
  return requestContext;
}

export function extractToolRuntimeContext(requestContext: unknown): ToolRuntimeContext {
  if (
    requestContext &&
    typeof requestContext === 'object' &&
    'get' in requestContext &&
    typeof (requestContext as { get: unknown }).get === 'function'
  ) {
    const ctx = requestContext as { get: (key: string) => unknown };
    return {
      runId: asString(ctx.get('runId')),
      agentId: asString(ctx.get('agentId')),
      companyId: asString(ctx.get('companyId')),
      taskId: asString(ctx.get('taskId')),
      goalId: asString(ctx.get('goalId')),
      projectId: asString(ctx.get('projectId')),
      jobId: asString(ctx.get('jobId')),
      threadId: asString(ctx.get('threadId')),
      requestingUserId: asString(ctx.get('requestingUserId')),
      requestingUserDisplayName: asString(ctx.get('requestingUserDisplayName')),
      apiKey: asString(ctx.get('apiKey')),
    };
  }

  const value = (requestContext ?? {}) as Record<string, unknown>;
  return {
    runId: asString(value.runId),
    agentId: asString(value.agentId),
    companyId: asString(value.companyId),
    taskId: asString(value.taskId),
    goalId: asString(value.goalId),
    projectId: asString(value.projectId),
    jobId: asString(value.jobId),
    threadId: asString(value.threadId),
    requestingUserId: asString(value.requestingUserId),
    requestingUserDisplayName: asString(value.requestingUserDisplayName),
    apiKey: asString(value.apiKey),
  };
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

export function toolHeaders(apiKey: string, runId?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${apiKey}`,
    'Content-Type': 'application/json',
  };
  if (runId) headers['X-Paperclip-Run-Id'] = runId;
  return headers;
}

/** Redact credential fields and known secret values, then cap the log line. */
function redactLoggedPayload(body: unknown, maxLen: number): string {
  const raw = typeof body === 'string' ? body : safeJson(body, maxLen * 4);
  let parsed: unknown = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = raw;
    }
  }
  const redacted = redactOutboundSecrets(parsed);
  return safeJson(redacted, maxLen);
}

export async function tracedAgentFetch(
  toolId: string,
  requestContext: unknown,
  path: string,
  init: RequestInit = {}
): Promise<Response> {
  const ctx = extractToolRuntimeContext(requestContext);
  const apiBase = getInternalApiUrl();
  const method = init.method ?? 'GET';
  const url = `${apiBase}${path}`;
  const start = Date.now();

  console.log(
    formatTrace('tool', ctx, `→ ${toolId} ${method} ${path}`, {
      apiBase,
      hasApiKey: Boolean(ctx.apiKey),
      hasRunId: Boolean(ctx.runId),
      hasAgentId: Boolean(ctx.agentId),
      body: init.body ? redactLoggedPayload(init.body, 200) : undefined,
    })
  );

  if (!ctx.apiKey) {
    console.warn(
      formatTrace('tool', ctx, `missing apiKey for ${toolId} — requestContext not passed to tool execute`)
    );
  }

  let response: Response;
  try {
    response = await fetch(url, {
      ...init,
      headers: {
        ...toolHeaders(ctx.apiKey ?? '', ctx.runId),
        ...(init.headers as Record<string, string> | undefined),
      },
    });
  } catch (err) {
    console.error(
      formatTrace('tool', ctx, `✗ ${toolId} network error`, {
        path,
        apiBase,
        ms: Date.now() - start,
        error: err instanceof Error ? err.message : String(err),
      })
    );
    throw err;
  }

  const logData: Record<string, unknown> = { ms: Date.now() - start, apiBase };
  if (!response.ok) {
    logData.body = redactLoggedPayload(await response.clone().text(), 400);
    console.warn(formatTrace('tool', ctx, `← ${toolId} HTTP ${response.status} ${method} ${path}`, logData));
  } else {
    console.log(formatTrace('tool', ctx, `← ${toolId} HTTP ${response.status} ${method} ${path}`, logData));
  }

  return response;
}
