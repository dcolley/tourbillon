/**
 * P0 (agent switch): the assistant chat's transcript comes from the thread's persisted messages.
 * A chat client only receives the events of the runs it streams itself, so without this a chat that
 * is opened again (switching agents in the sidebar, a reload) showed none of the earlier turns, nor
 * anything the agent wrote while the user was elsewhere. The chat now loads the thread's messages
 * every time it opens (GET /api/assistant/agents/[agentId]/threads/[threadId]/messages, never cached)
 * and shows them as chat items before any new run.
 *
 * Messages are Mastra v2 memory messages (`content.parts`: text, reasoning, tool-invocation, …).
 */
import { stripDashboardContext } from '@/lib/chat/dashboard-context';
// TB-HOTFIX-REDACT (MUST-4): the web notice path re-applies the ONE redactor defensively.
import { redactErrorText, stripNoticeDirectives } from '@/lib/agui/redact-error';
import type { AgentChatItem, MessageFailure } from './chat-state';
import { classifySendError } from './send-error';
import { AguiThreadBootstrapError, isUsableAguiId } from './thread-bootstrap';

export interface StoredThreadMessage {
  id: string;
  role: string;
  content: unknown;
  createdAt?: string;
  type?: string;
}

type Part = { type?: unknown; [key: string]: unknown };

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function partsOf(content: unknown): Part[] | null {
  const parts = (content as { parts?: unknown } | null | undefined)?.parts;
  return Array.isArray(parts) ? (parts.filter((p) => p && typeof p === 'object') as Part[]) : null;
}

/** Text of a message without parts (`content` a string, or `content.content` a string). */
function plainContent(content: unknown): string {
  if (typeof content === 'string') return content;
  const inner = (content as { content?: unknown } | null | undefined)?.content;
  return typeof inner === 'string' ? inner : '';
}

function userText(message: StoredThreadMessage): string {
  const parts = partsOf(message.content);
  if (!parts) return plainContent(message.content);
  return parts
    .map((p) => {
      if (p.type === 'text' && typeof p.text === 'string') return p.text;
      if (p.type === 'data-user-message') {
        const data = p.data as { contents?: unknown } | undefined;
        if (typeof data?.contents === 'string') return data.contents;
        if (typeof p.contents === 'string') return p.contents;
      }
      return '';
    })
    .join('');
}

function reasoningText(part: Part): string {
  if (typeof part.reasoning === 'string' && part.reasoning) return part.reasoning;
  if (typeof part.text === 'string' && part.text) return part.text;
  const details = Array.isArray(part.details) ? part.details : [];
  return details
    .map((d) => ((d as { type?: unknown; text?: unknown })?.type === 'text' ? String((d as { text?: unknown }).text ?? '') : ''))
    .join('');
}

function resultText(result: unknown): string {
  if (typeof result === 'string') return result;
  try {
    return JSON.stringify(result) ?? '';
  } catch {
    return String(result);
  }
}

function argsText(args: unknown): string {
  if (args === undefined || args === null) return '{}';
  if (typeof args === 'string') return args;
  try {
    return JSON.stringify(args);
  } catch {
    return '{}';
  }
}

/** Assistant message → text / reasoning / tool items, with ids as the live stream names them. */
function assistantItems(message: StoredThreadMessage): AgentChatItem[] {
  const parts = partsOf(message.content);
  if (!parts) {
    const text = plainContent(message.content);
    return text ? [{ kind: 'assistant', id: message.id, text, streaming: false }] : [];
  }
  const out: AgentChatItem[] = [];
  // Same segment ids as lib/agui/session-events.ts (segmentId): one counter per message for text and
  // reasoning segments; a text segment that comes first is the message id, any other segment
  // `<id>:<kind>:<n>` (lib/assistant/feedback.ts maps them back to the message id).
  let segments = 0;
  const segmentId = (kind: 'text' | 'reasoning') => {
    const n = segments++;
    return kind === 'text' && n === 0 ? message.id : `${message.id}:${kind}:${n}`;
  };
  let last: 'text' | 'reasoning' | 'other' = 'other';
  for (const part of parts) {
    if (part.type === 'text') {
      const text = typeof part.text === 'string' ? part.text : '';
      if (!text) continue;
      const prev = out[out.length - 1];
      if (last === 'text' && prev?.kind === 'assistant') {
        out[out.length - 1] = { ...prev, text: prev.text + text };
      } else {
        out.push({ kind: 'assistant', id: segmentId('text'), text, streaming: false });
      }
      last = 'text';
    } else if (part.type === 'reasoning') {
      const text = reasoningText(part);
      if (!text) continue;
      const prev = out[out.length - 1];
      if (last === 'reasoning' && prev?.kind === 'reasoning') {
        out[out.length - 1] = { ...prev, text: prev.text + text };
      } else {
        out.push({ kind: 'reasoning', id: segmentId('reasoning'), text, streaming: false });
      }
      last = 'reasoning';
    } else if (part.type === 'tool-invocation') {
      const inv = (part.toolInvocation ?? {}) as Record<string, unknown>;
      const id = str(inv.toolCallId);
      if (!id) continue;
      const done = inv.state === 'result';
      out.push({
        kind: 'tool',
        id,
        name: str(inv.toolName) ?? 'tool',
        argsText: argsText(inv.args),
        // Without a stored result the call has not finished (or still waits on a card: restorePending
        // marks those suspended again once the history is shown).
        status: done ? 'done' : 'running',
        ...(done ? { result: resultText(inv.result) } : {}),
        parentMessageId: message.id,
      });
      last = 'other';
    } else {
      // step-start, source, file, data-*: not shown in the assistant chat.
      if (part.type !== 'step-start') last = 'other';
    }
  }
  return out;
}

const isUserTurn = (m: StoredThreadMessage) => m.role === 'user' || m.role === 'signal';

/**
 * TB-364 (A2/A28/A35, R2): the stored failure marker on a user row — written server-side under
 * `content.metadata` (message-level metadata, the same bag #367 reads `metadata.signal` from):
 * { clientMessageId, tb364State: failed|discarded|waiting|running, tb364Category, tb364Attempts,
 * tb364Detail (REDACTED — A25b), tb364RetryAfterMs, tb364Partial, tb364ToolRan }. Failure detection
 * is BY MARKER ONLY (A29): a row without one renders delivered, no "no reply" heuristic. The
 * classifier re-applies the redactor defensively, so a legacy raw string still renders redacted.
 */
interface StoredTb364Marker {
  clientMessageId?: string;
  state?: 'failed' | 'discarded' | 'waiting' | 'running';
  category?: string;
  retryable?: boolean;
  attempts?: number;
  technical?: string;
  retryAfterMs?: number;
  partial?: boolean;
  toolRan?: boolean;
  /** Original text of a discarded row (whose stored text became the placeholder). */
  text?: string;
}

function tb364Marker(message: StoredThreadMessage): StoredTb364Marker | null {
  const meta = (message.content as { metadata?: Record<string, unknown> } | null | undefined)?.metadata;
  if (!meta) return null;
  // Server-written marker bags live at content.metadata (flat `tb364*` attrs) or under the signal
  // attributes bag; accept both placements and both key spellings (`clientMessageId` / `tb364Key`).
  const signal = (meta.signal && typeof meta.signal === 'object' ? meta.signal : null) as { attributes?: unknown } | null;
  const candidates: Record<string, unknown>[] = [];
  if (meta.tb364 && typeof meta.tb364 === 'object') candidates.push(meta.tb364 as Record<string, unknown>);
  if (signal?.attributes && typeof signal.attributes === 'object') candidates.push(signal.attributes as Record<string, unknown>);
  candidates.push(meta);
  for (const bag of candidates) {
    const clientMessageId =
      (typeof bag.clientMessageId === 'string' && bag.clientMessageId) ||
      (typeof bag.tb364Key === 'string' && bag.tb364Key) ||
      undefined;
    const rawState = typeof bag.tb364State === 'string' ? bag.tb364State : undefined;
    const state =
      rawState === 'failed' || rawState === 'discarded' || rawState === 'waiting' || rawState === 'running'
        ? rawState
        : undefined;
    if (!clientMessageId && !state) continue;
    const technicalRaw = typeof bag.tb364Technical === 'string' ? bag.tb364Technical : typeof bag.tb364Detail === 'string' ? bag.tb364Detail : undefined;
    const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    return {
      ...(clientMessageId ? { clientMessageId } : {}),
      ...(state ? { state } : {}),
      ...(typeof bag.tb364Category === 'string' ? { category: bag.tb364Category } : {}),
      ...(typeof bag.tb364Retryable === 'boolean' ? { retryable: bag.tb364Retryable } : {}),
      ...(num(bag.tb364Attempts) !== undefined ? { attempts: num(bag.tb364Attempts) } : {}),
      ...(technicalRaw !== undefined ? { technical: technicalRaw } : {}),
      ...(num(bag.tb364RetryAfterMs) !== undefined ? { retryAfterMs: num(bag.tb364RetryAfterMs) } : {}),
      ...(bag.tb364Partial === true ? { partial: true } : {}),
      ...(bag.tb364ToolRan === true ? { toolRan: true } : {}),
      ...(typeof bag.tb364Text === 'string' ? { text: bag.tb364Text } : {}),
    };
  }
  return null;
}

/** TB-364: stored user row (+ marker) → the user chat item, in its stored delivery state. */
function tb364UserItem(message: StoredThreadMessage, id: string, text: string): AgentChatItem {
  const marker = tb364Marker(message);
  // A35: a discarded row's stored text is the placeholder — the marker carries the original text,
  // which is what the greyed "Not sent" bubble shows.
  const base = { kind: 'user' as const, id, text: marker?.text ?? text, mode: 'run' as const };
  if (!marker) return { ...base, delivery: 'delivered' };
  const keyed = marker.clientMessageId ? { clientMessageId: marker.clientMessageId } : {};
  switch (marker.state) {
    case 'failed': {
      const classified = classifySendError({
        kind: 'run',
        ...(marker.technical ? { message: marker.technical } : {}),
        ...(marker.category ? { category: marker.category } : {}),
        ...(typeof marker.retryable === 'boolean' ? { retryable: marker.retryable } : {}),
        ...(marker.retryAfterMs !== undefined ? { retryAfterMs: marker.retryAfterMs } : {}),
      });
      const failure: MessageFailure = {
        ...classified,
        fromServer: true,
        ...(marker.partial ? { partial: true } : {}),
        ...(marker.toolRan ? { toolRan: true } : {}),
      };
      return { ...base, ...keyed, delivery: 'failed', failure, ...(marker.attempts !== undefined ? { attempts: marker.attempts } : {}) };
    }
    case 'discarded':
      return { ...base, ...keyed, delivery: 'discarded' };
    case 'waiting':
      return { ...base, ...keyed, delivery: 'waiting' };
    case 'running':
      return { ...base, ...keyed, delivery: 'retrying' };
    default:
      return { ...base, ...keyed, delivery: 'delivered' };
  }
}

/**
 * TB-363 (R1): a persisted task-progress signal (role 'signal') is the runner/tool fan-out's
 * notice row — Mastra stores it as a `data-signal` part (or, in raw memory rows, under
 * `content.metadata.signal`) with tagName 'task-progress' and attributes {taskId, runId,
 * stage, status}. Base rendered these as NOTHING (userText reads only text /
 * data-user-message, so the row's text is '' and the user-turn branch dropped it). Surface it
 * as its own notice item; the model may say nothing, the notice still shows.
 */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/**
 * Task-progress signal as Mastra 1.81 `signalToDBMessage` stores it, after parsing.
 * `metadata.technical` is a real string: the full redacted text Mastra persists at
 * `content.metadata.signal.metadata.technical` (capped at 2000). The 120-char attribute
 * bag is not part of this shape — the notice does not read it.
 */
interface ParsedTaskProgressAttributes {
  stage?: string;
  status?: string;
  title?: string;
  taskId?: string;
  runId?: string;
  hasResult?: string;
}

interface ParsedTaskProgressMetadata {
  technical: string;
}

interface ParsedTaskProgressSignal {
  contents?: string;
  tagName?: string;
  type?: string;
  attributes?: ParsedTaskProgressAttributes;
  metadata?: ParsedTaskProgressMetadata;
}

function parseAttributes(value: unknown): ParsedTaskProgressAttributes | undefined {
  if (!isPlainObject(value)) return undefined;
  const attributes: ParsedTaskProgressAttributes = {};
  const stage = optionalString(value.stage);
  const status = optionalString(value.status);
  const title = optionalString(value.title);
  const taskId = optionalString(value.taskId);
  const runId = optionalString(value.runId);
  const hasResult = optionalString(value.hasResult);
  if (stage) attributes.stage = stage;
  if (status) attributes.status = status;
  if (title) attributes.title = title;
  if (taskId) attributes.taskId = taskId;
  if (runId) attributes.runId = runId;
  if (hasResult) attributes.hasResult = hasResult;
  return Object.keys(attributes).length > 0 ? attributes : undefined;
}

function parseSignalMetadata(value: unknown): ParsedTaskProgressMetadata | undefined {
  if (!isPlainObject(value)) return undefined;
  const technical = optionalString(value.technical);
  return technical ? { technical } : undefined;
}

/** Narrow a raw signal object to the fields the notice renderer reads. */
function parseTaskProgressSignal(raw: unknown): ParsedTaskProgressSignal | null {
  if (!isPlainObject(raw)) return null;
  const contents = optionalString(raw.contents);
  const tagName = optionalString(raw.tagName);
  const type = optionalString(raw.type);
  const attributes = parseAttributes(raw.attributes);
  const metadata = parseSignalMetadata(raw.metadata);
  return {
    ...(contents ? { contents } : {}),
    ...(tagName ? { tagName } : {}),
    ...(type ? { type } : {}),
    ...(attributes ? { attributes } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

function signalBag(message: StoredThreadMessage): ParsedTaskProgressSignal | null {
  const parts = partsOf(message.content);
  const signalPart = parts?.find((p) => {
    if (p.type !== 'data-signal') return false;
    const data = isPlainObject(p.data) ? p.data : p;
    return data.tagName === 'task-progress';
  });
  if (signalPart) return parseTaskProgressSignal(isPlainObject(signalPart.data) ? signalPart.data : signalPart);
  const meta = (message.content as { metadata?: { signal?: unknown } } | null | undefined)?.metadata?.signal;
  if (isPlainObject(meta) && (meta.tagName ?? meta.type) === 'task-progress') {
    // Mastra 1.81 stores an accepted signal as role 'signal' with a plain TEXT part plus
    // content.metadata.signal ({id, type, tagName, createdAt, acceptedAt, attributes,
    // metadata, author, transient}) — the human line is the text part (verified against
    // real PG rows in the TN cells). Redacted technical text is signal.metadata.technical,
    // not a top-level `technical` (signalToDBMessage does not keep one).
    const parsed = parseTaskProgressSignal(meta);
    if (!parsed) return null;
    const text = parts?.find((p) => p.type === 'text');
    const textContents = text && typeof text.text === 'string' && text.text ? text.text : undefined;
    return textContents ? { ...parsed, contents: textContents } : parsed;
  }
  if ((message as { type?: unknown }).type === 'task-progress') {
    const text = parts?.find((p) => p.type === 'text');
    const attrs = (message as { attributes?: unknown }).attributes;
    return parseTaskProgressSignal({
      tagName: 'task-progress',
      type: 'task-progress',
      ...(text && typeof text.text === 'string' ? { contents: text.text } : {}),
      ...(attrs ? { attributes: attrs } : {}),
    });
  }
  return null;
}

/**
 * TB-363 (MUST-2): true when a stored row IS a task-progress signal row (real Mastra 1.81
 * shape: role 'signal' + a plain TEXT part + content.metadata.signal.tagName 'task-progress';
 * older rows may carry a data-signal part instead). Such a row is the runner/tool fan-out's
 * NOTICE — never a fake user turn. Shared by the history renderer and the live SSE path.
 */
export function isTaskProgressSignalRow(message: { role?: unknown; content?: unknown; type?: unknown }): boolean {
  if (message.role !== 'signal') return false;
  if ((message as { type?: unknown }).type === 'task-progress') return true;
  const parts = partsOf(message.content);
  if (
    parts?.some(
      (p) =>
        p.type === 'data-signal' &&
        ((p.data as Record<string, unknown> | undefined)?.tagName ?? (p as Record<string, unknown>).tagName) === 'task-progress',
    )
  ) {
    return true;
  }
  const meta = (message.content as { metadata?: { signal?: Record<string, unknown> } } | null | undefined)?.metadata?.signal;
  return Boolean(meta && (meta.tagName ?? meta.type) === 'task-progress');
}

function taskProgressNoticeItem(message: StoredThreadMessage): AgentChatItem | null {
  if (message.role !== 'signal') return null;
  const bag = signalBag(message);
  if (!bag) return null;
  const attrs = bag.attributes ?? {};
  const stage = attrs.stage ?? bag.type ?? 'update';
  const title = attrs.title;
  const rawContents = bag.contents ?? '';
  const label =
    stage === 'waiting_on_user'
      ? 'Waiting on you'
      : stage === 'failed'
        ? 'Failed'
        : stage === 'done'
          ? 'Done'
          : stage === 'started'
            ? 'Started'
            : stage === 'retrying'
              ? 'Retrying'
              : stage === 'needs_review'
                ? 'Needs another look'
                : stage;
  // TB-HOTFIX-REDACT (MUST-4 / M13 / N1a): DEFENSIVE redaction + directive strip on the
  // RELOAD path — a legacy stored row whose contents were written before the hotfix (raw
  // engine text + model directives) must still render clean. The failed toggle reads ONLY
  // `content.metadata.signal.metadata.technical` (the full redacted text Mastra persists,
  // capped at 2000). It does not fall back to the 120-char attribute-bag copy. A legacy
  // row with no metadata slot still uses its redacted raw contents.
  const text =
    stripNoticeDirectives(redactErrorText(rawContents)).trim() ||
    `Task ${label}${title ? `: "${title}"` : ''}.`;
  const persistedTechnical = bag.metadata?.technical;
  // Directives never belong in the toggle body either (M13: a legacy row's raw contents
  // is the fallback body — the model-directed sentences must be stripped there too).
  const technical =
    stage === 'failed' ? redactErrorText(stripNoticeDirectives(persistedTechnical ?? rawContents)) : undefined;
  const taskId = attrs.taskId;
  const runId = attrs.runId;
  return {
    kind: 'notice',
    id: `${message.id}:notice`,
    noticeKind: 'task-progress',
    stage,
    text,
    ...(technical ? { technical } : {}),
    ...(taskId ? { taskId } : {}),
    ...(runId ? { runId } : {}),
    ...(attrs.hasResult === '1' ? { resultWake: true as const } : {}),
  };
}

/**
 * Persisted thread messages (oldest first) → assistant chat items: user turns (dashboard context block
 * removed), assistant text, reasoning and tool calls. System / tool-role messages are not shown.
 * A tool call stored twice (call, then result) keeps one item with the latest state.
 *
 * DM-2: each item carries the message's `createdAt` as a display-only `at` (see chat-state.ts), so
 * the chat can position DM chips around it in the transcript.
 */
export function chatItemsFromStoredMessages(messages: readonly StoredThreadMessage[]): AgentChatItem[] {
  const items: AgentChatItem[] = [];
  const seen = new Map<string, number>();
  const push = (item: AgentChatItem, at: string | undefined) => {
    const key = `${item.kind}\u0000${item.id}`;
    const stamped: AgentChatItem =
      at !== undefined && !Number.isNaN(Date.parse(at)) ? { ...item, at } : item;
    const at2 = seen.get(key);
    if (at2 === undefined) {
      seen.set(key, items.length);
      items.push(stamped);
    } else if (stamped.kind === 'tool' && (stamped.status === 'done' || (items[at2] as { status?: string }).status !== 'done')) {
      items[at2] = stamped;
    }
  };
  for (const message of messages) {
    if (!message || typeof message.id !== 'string') continue;
    if (isUserTurn(message)) {
      // TB-363 (MUST-2): a task-progress signal row is the fan-out's NOTICE — it carries the
      // human line in a plain TEXT part, so the user-turn branch below would draw a fake
      // right-aligned user bubble for it and the notice would show TWICE (bubble + notice).
      // Such rows render ONLY as the notice item.
      const notice = taskProgressNoticeItem(message);
      if (notice) {
        push(notice, message.createdAt);
      } else {
        const text = stripDashboardContext(userText(message));
        if (text.trim()) push(tb364UserItem(message, message.id, text), message.createdAt);
        else {
          // TB-364 (A28/A2): a tb364-queue / tb364-marker signal row carries its text only in the
          // marker attrs — render the waiting/failed bubble from the marker (never as a notice).
          const m = tb364Marker(message);
          if (m?.clientMessageId && m.state && m.state !== 'running' && (m.text?.trim() || m.state !== 'waiting')) {
            push(tb364UserItem(message, message.id, ''), message.createdAt);
          }
        }
      }
    } else if (message.role === 'assistant') {
      for (const item of assistantItems(message)) push(item, message.createdAt);
    }
  }
  // TB-364 (A6/A16/A28/A35): one bubble per clientMessageId — the FIRST position wins (the bubble
  // never moves), the text comes from the row that has it, and a SERVER failure marker outlives a
  // later unkeyed-marker row that would otherwise render the same message delivered.
  {
    // A28→A10: a queue row still marked waiting whose follow-up was since delivered (stored as an
    // unkeyed delivered row with the same text) is stale — the delivered row wins, the waiting
    // placeholder must not linger as a permanent "waiting" bubble.
    const deliveredTexts = new Set(
      items
        .filter((it) => it.kind === 'user' && it.delivery === 'delivered' && !it.clientMessageId)
        .map((it) => (it.kind === 'user' ? it.text.trim() : '')),
    );
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.kind === 'user' && it.delivery === 'waiting' && it.clientMessageId && deliveredTexts.has(it.text.trim())) {
        items.splice(i, 1);
      }
    }
  }
  {
    const byKey = new Map<string, number>();
    const collapsed: AgentChatItem[] = [];
    for (const it of items) {
      const key = it.kind === 'user' ? it.clientMessageId : undefined;
      if (!key) {
        collapsed.push(it);
        continue;
      }
      const at = byKey.get(key);
      if (at === undefined) {
        byKey.set(key, collapsed.length);
        collapsed.push(it);
        continue;
      }
      const prev = collapsed[at] as Extract<AgentChatItem, { kind: 'user' }>;
      const next = it as Extract<AgentChatItem, { kind: 'user' }>;
      const keepFailure = prev.failure?.fromServer === true && !next.failure;
      collapsed[at] = {
        ...next,
        id: prev.id,
        at: prev.at,
        text: next.text.trim() ? next.text : prev.text,
        ...(keepFailure
          ? { delivery: prev.delivery, failure: prev.failure, attempts: next.attempts ?? prev.attempts }
          : {}),
      };
    }
    if (collapsed.length !== items.length) {
      items.length = 0;
      items.push(...collapsed);
    }
    // A36 (reload): an assistant row stored under a failed-with-partial marker is the incomplete
    // attempt — mark it so it renders data-partial="true" and is never removed or overwritten.
    for (let i = 0; i < items.length; i++) {
      const u = items[i];
      if (u.kind !== 'user' || u.delivery !== 'failed' || !u.failure?.partial) continue;
      for (let j = i + 1; j < items.length; j++) {
        const it = items[j];
        if (it.kind === 'user' || it.kind === 'notice') break;
        if (it.kind === 'assistant' && !it.partial) items[j] = { ...it, partial: true };
      }
    }
  }
  // TB-363 (S1 / contract M17): a needs-input ask stops being the CURRENT ask once the human
  // answered and the task RESUMED — a later `started` (pending→running) notice for the same
  // taskId. The superseded waiting_on_user notice is not presented. A done/failed without an
  // intervening resume does NOT resolve the ask (the contract scopes resolution to the resume).
  const progressedAt = new Map<string, number>();
  items.forEach((it, i) => {
    const n = it as { kind?: string; noticeKind?: string; stage?: string; taskId?: string };
    if (n.kind === 'notice' && n.noticeKind === 'task-progress' && n.taskId && n.stage === 'started') {
      progressedAt.set(n.taskId, i);
    }
  });
  const resolved = items.filter((it, i) => {
    const n = it as { kind?: string; noticeKind?: string; stage?: string; taskId?: string };
    return !(n.kind === 'notice' && n.noticeKind === 'task-progress' && n.stage === 'waiting_on_user'
      && n.taskId && (progressedAt.get(n.taskId) ?? -1) > i);
  });
  return resolved;
}

export interface ThreadHistoryPage {
  /** Oldest first. */
  messages: StoredThreadMessage[];
  /** Older messages exist before this page (show "Load previous"). */
  hasMore: boolean;
}

/**
 * CHAT-PAGE-1: one page of the thread's persisted messages, bypassing any HTTP cache: without
 * `before` the newest `limit`, with `before` (a stored message id) the `limit` messages before it.
 * Without `limit` and `before` the whole transcript (`hasMore: false`).
 */
export async function fetchThreadHistoryPage(opts: {
  agentId: string;
  threadId: string;
  limit?: number;
  before?: string | null;
  fetch?: typeof fetch;
  signal?: AbortSignal;
}): Promise<ThreadHistoryPage> {
  const f = opts.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
  if (!isUsableAguiId(opts.agentId)) throw new AguiThreadBootstrapError('Agent not found', 404);
  if (!isUsableAguiId(opts.threadId)) throw new AguiThreadBootstrapError('Thread not found', 404);
  const params = new URLSearchParams();
  if (opts.limit !== undefined) params.set('limit', String(opts.limit));
  if (opts.before) params.set('before', opts.before);
  const qs = params.toString();
  const url = `/api/assistant/agents/${encodeURIComponent(opts.agentId)}/threads/${encodeURIComponent(opts.threadId)}/messages${qs ? `?${qs}` : ''}`;
  const res = await f(url, { method: 'GET', cache: 'no-store', signal: opts.signal });
  let body: { messages?: unknown; hasMore?: unknown; error?: unknown } = {};
  try {
    body = ((await res.json()) as typeof body) ?? {};
  } catch {
    /* not JSON */
  }
  if (!res.ok) {
    throw new AguiThreadBootstrapError(typeof body.error === 'string' && body.error ? body.error : 'Could not load this chat', res.status);
  }
  return {
    messages: Array.isArray(body.messages) ? (body.messages as StoredThreadMessage[]) : [],
    hasMore: body.hasMore === true,
  };
}

/**
 * Fetches every persisted message of the agent's thread, bypassing any HTTP cache, so each time the
 * chat opens it shows the conversation as it is now. (CHAT-PAGE-1: the chat loads pages with
 * fetchThreadHistoryPage; this full read remains for other callers.)
 */
export async function fetchThreadHistory(opts: {
  agentId: string;
  threadId: string;
  fetch?: typeof fetch;
  signal?: AbortSignal;
}): Promise<StoredThreadMessage[]> {
  return (await fetchThreadHistoryPage(opts)).messages;
}
