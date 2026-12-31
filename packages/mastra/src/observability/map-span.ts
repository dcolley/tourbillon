import { SpanType, TracingEventType, type AnyExportedSpan } from '@mastra/core/observability';
import type { NewAgentObservabilityEvent } from '@tourbillon/db';
import {
  observabilityMaxPayloadBytes,
  observabilityPreviewChars,
  type ObservabilityEventStatus,
  type ObservabilityEventType,
  isSystemMessageTripwire,
  extractTripwireTokenCounts,
  formatSystemMessageTripwireError,
} from '@tourbillon/shared';
import { randomUUID } from 'crypto';
import { resolveSpanErrorText } from './resolve-span-error-text';
import { TOOL_SCHEMA_BYTES_KEY, TOOL_SCHEMA_COUNT_KEY } from '../tool-search';

const SPAN_TYPE_MAP: Partial<Record<SpanType, ObservabilityEventType>> = {
  [SpanType.AGENT_RUN]: 'agent_run',
  [SpanType.MODEL_GENERATION]: 'model_generation',
  [SpanType.MODEL_STEP]: 'model_step',
  [SpanType.MODEL_INFERENCE]: 'model_inference',
  [SpanType.MODEL_CHUNK]: 'model_chunk',
  [SpanType.TOOL_CALL]: 'tool_call',
  [SpanType.MCP_TOOL_CALL]: 'mcp_tool_call',
  [SpanType.CLIENT_TOOL_CALL]: 'tool_call',
  [SpanType.MEMORY_OPERATION]: 'generic', // Will be refined by isObservationalMemorySpan
  [SpanType.PROCESSOR_RUN]: 'generic', // May contain OM operations
};

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function previewValue(value: unknown, maxChars: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  let text: string;
  if (typeof value === 'string') {
    text = value;
  } else {
    try {
      text = JSON.stringify(value);
    } catch {
      text = String(value);
    }
  }
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  return trimmed.length > maxChars ? `${trimmed.slice(0, maxChars)}…` : trimmed;
}

function capPayload(value: unknown, maxBytes: number): Record<string, unknown> {
  const base: Record<string, unknown> =
    value && typeof value === 'object' && !Array.isArray(value)
      ? { ...(value as Record<string, unknown>) }
      : { value };

  let serialized = JSON.stringify(base);
  if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) {
    return base;
  }

  return {
    truncated: true,
    preview: serialized.slice(0, Math.min(maxBytes, 4000)),
  };
}

function readContextRaw(ctx: unknown, key: string): unknown {
  if (
    ctx &&
    typeof ctx === 'object' &&
    'get' in ctx &&
    typeof (ctx as { get: unknown }).get === 'function'
  ) {
    return (ctx as { get: (k: string) => unknown }).get(key);
  }
  if (ctx && typeof ctx === 'object') {
    return (ctx as Record<string, unknown>)[key];
  }
  return undefined;
}

function readContextValue(ctx: unknown, key: string): string | undefined {
  return asString(readContextRaw(ctx, key));
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function readToolSchemaStats(span: AnyExportedSpan): {
  toolSchemaCount?: number;
  toolSchemaBytes?: number;
} {
  const meta = (span.metadata ?? {}) as Record<string, unknown>;
  const count =
    asFiniteNumber(readContextRaw(span.requestContext, TOOL_SCHEMA_COUNT_KEY)) ??
    asFiniteNumber(meta[TOOL_SCHEMA_COUNT_KEY]);
  const bytes =
    asFiniteNumber(readContextRaw(span.requestContext, TOOL_SCHEMA_BYTES_KEY)) ??
    asFiniteNumber(meta[TOOL_SCHEMA_BYTES_KEY]);
  return {
    ...(count !== undefined ? { toolSchemaCount: count } : {}),
    ...(bytes !== undefined ? { toolSchemaBytes: bytes } : {}),
  };
}

function extractContext(span: AnyExportedSpan): {
  companyId?: string;
  heartbeatRunId?: string;
  jobId?: string;
  agentId?: string;
  issueId?: string;
  projectId?: string;
  goalId?: string;
} {
  const ctx = span.requestContext;
  const meta = (span.metadata ?? {}) as Record<string, unknown>;

  return {
    companyId: readContextValue(ctx, 'companyId') ?? asString(meta.companyId),
    heartbeatRunId:
      readContextValue(ctx, 'runId') ??
      asString(meta.heartbeatRunId) ??
      asString(meta.runId),
    jobId: readContextValue(ctx, 'jobId') ?? asString(meta.jobId),
    agentId:
      readContextValue(ctx, 'agentId') ??
      asString(meta.agentId) ??
      asString(span.entityId),
    issueId:
      readContextValue(ctx, 'taskId') ??
      asString(meta.issueId) ??
      asString(meta.taskId),
    projectId: readContextValue(ctx, 'projectId') ?? asString(meta.projectId),
    goalId: readContextValue(ctx, 'goalId') ?? asString(meta.goalId),
  };
}

/**
 * Detect if a span is an Observational Memory operation and return the specific type.
 * Mastra Memory emits MEMORY_OPERATION or PROCESSOR_RUN spans for OM.
 * Distinguish observation vs reflection by span name, metadata, or entity name.
 */
function detectObservationalMemoryType(span: AnyExportedSpan): ObservabilityEventType | null {
  const spanType = span.type as SpanType;
  if (spanType !== SpanType.MEMORY_OPERATION && spanType !== SpanType.PROCESSOR_RUN) {
    return null;
  }

  // Check span name for OM keywords
  const name = typeof span.name === 'string' ? span.name.toLowerCase() : '';
  const entityName = typeof span.entityName === 'string' ? span.entityName.toLowerCase() : '';
  
  // Check metadata and attributes for OM indicators
  const meta = (span.metadata ?? {}) as Record<string, unknown>;
  const attrs = (span.attributes ?? {}) as Record<string, unknown>;
  
  // Look for observation indicators
  if (
    name.includes('observation') ||
    name.includes('observe') ||
    entityName.includes('observation') ||
    meta.observation !== undefined ||
    attrs.observation !== undefined ||
    attrs.observations !== undefined ||
    meta.observations !== undefined
  ) {
    return 'om_observation';
  }
  
  // Look for reflection indicators
  if (
    name.includes('reflection') ||
    name.includes('reflect') ||
    entityName.includes('reflection') ||
    meta.reflection !== undefined ||
    attrs.reflection !== undefined
  ) {
    return 'om_reflection';
  }
  
  // If it's a memory operation but not clearly observation/reflection, keep as generic
  return null;
}

function mapEventType(span: AnyExportedSpan): ObservabilityEventType {
  // Check for Observational Memory first
  const omType = detectObservationalMemoryType(span);
  if (omType) return omType;
  
  return SPAN_TYPE_MAP[span.type as SpanType] ?? 'generic';
}

function mapStatus(span: AnyExportedSpan): ObservabilityEventStatus {
  if (span.errorInfo) return 'error';
  
  // Check for system-message tripwire in output
  if (span.output && isSystemMessageTripwire(span.output)) {
    return 'error';
  }
  
  return 'ok';
}

function durationMs(span: AnyExportedSpan): number | undefined {
  if (!span.startTime || !span.endTime) return undefined;
  const ms = span.endTime.getTime() - span.startTime.getTime();
  return ms >= 0 ? ms : undefined;
}

function tokenUsage(span: AnyExportedSpan): { input?: number; output?: number } {
  const usage = (span.attributes as { usage?: Record<string, number> } | undefined)?.usage;
  if (!usage) return {};
  const input = usage.promptTokens ?? usage.inputTokens;
  const output = usage.completionTokens ?? usage.outputTokens;
  return {
    input: typeof input === 'number' ? input : undefined,
    output: typeof output === 'number' ? output : undefined,
  };
}

/**
 * Enrich errorInfo with full AI_APICallError fields for diagnostics.
 * Ensures statusCode, url, responseBody, and data are preserved in the payload.
 * Note: errorInfo is enriched by the exporter before this function is called.
 */
function enrichErrorInfo(errorInfo: unknown, context: ReturnType<typeof extractContext>): unknown {
  if (!errorInfo || typeof errorInfo !== 'object') return errorInfo;
  
  const err = errorInfo as Record<string, unknown>;
  
  // errorInfo already has the enriched fields from the exporter
  // We just need to cap responseBody if present
  const enriched: Record<string, unknown> = { ...err };

  // Cap responseBody to prevent huge payloads
  if (typeof enriched.responseBody === 'string') {
    const body = enriched.responseBody as string;
    if (body.length > 2000) {
      enriched.responseBody = `${body.slice(0, 2000)}… [truncated, full length: ${body.length}]`;
    }
  }
  
  return enriched;
}

export function mapExportedSpanToEvent(span: AnyExportedSpan): NewAgentObservabilityEvent | null {
  const context = extractContext(span);
  if (!context.companyId) return null;

  const previewChars = observabilityPreviewChars();
  const maxPayloadBytes = observabilityMaxPayloadBytes();
  const tokens = tokenUsage(span);
  const attrs = span.attributes as Record<string, unknown> | undefined;
  const toolId =
    asString(attrs?.toolId) ??
    (span.type === SpanType.TOOL_CALL || span.type === SpanType.MCP_TOOL_CALL
      ? span.name
      : undefined);

  const occurredAt = span.endTime ?? span.startTime ?? new Date();
  const eventType = mapEventType(span);
  const name =
    (typeof span.name === 'string' && span.name.trim()) ||
    toolId ||
    eventType;

  const status = mapStatus(span);
  let errorText = resolveSpanErrorText(span);
  const toolSchemaStats = eventType === 'model_step' ? readToolSchemaStats(span) : {};
  
  // For system-message tripwire, enhance error text with token counts
  if (status === 'error' && !span.errorInfo && span.output && isSystemMessageTripwire(span.output)) {
    const counts = extractTripwireTokenCounts(span.output);
    errorText = formatSystemMessageTripwireError(counts.systemTokens, counts.limit);
  }
  
  return {
    id: randomUUID(),
    companyId: context.companyId,
    traceId: span.traceId,
    spanId: span.id,
    parentSpanId: span.parentSpanId,
    heartbeatRunId: context.heartbeatRunId,
    jobId: context.jobId,
    agentId: context.agentId,
    issueId: context.issueId,
    projectId: context.projectId,
    goalId: context.goalId,
    eventType,
    name,
    status,
    model: asString((attrs as { model?: string } | undefined)?.model),
    toolId,
    inputPreview: previewValue(span.input, previewChars),
    outputPreview: previewValue(span.output, previewChars),
    payload: capPayload(
      {
        input: span.input,
        output: span.output,
        attributes: span.attributes,
        metadata: span.metadata,
        errorInfo: enrichErrorInfo(span.errorInfo, context),
        tags: span.tags,
        entityType: span.entityType,
        entityId: span.entityId,
        entityName: span.entityName,
        ...toolSchemaStats,
      },
      maxPayloadBytes
    ),
    errorText,
    durationMs: durationMs(span),
    inputTokens: tokens.input,
    outputTokens: tokens.output,
    startedAt: span.startTime,
    occurredAt,
  };
}

export function shouldPersistTracingEvent(eventType: TracingEventType): boolean {
  return eventType === TracingEventType.SPAN_ENDED;
}
