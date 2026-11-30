/**
 * AGUI-1b: client-side state for one AG-UI agent chat thread, as a pure reducer over the events the
 * AG-UI endpoint sends (lib/agui/session-events.ts) plus the client's own actions. No React here;
 * see agent-chat-client.ts for the run / control state machine and components/assistant/* for the UI.
 */
import type { AguiClientEvent } from './sse';

/** CUSTOM event names sent by the endpoint (mirrors AGUI_CUSTOM in lib/agui/session-events.ts). */
export const AGUI_CLIENT_CUSTOM = {
  toolApprovalRequired: 'tourbillon.tool_approval_required',
  toolSuspended: 'tourbillon.tool_suspended',
  followUpQueued: 'tourbillon.follow_up_queued',
  followUpDropped: 'tourbillon.follow_up_dropped',
  control: 'tourbillon.control',
} as const;

/**
 * - idle: nothing running for this client;
 * - starting: run request sent, no RUN_STARTED yet;
 * - running: the run stream is open;
 * - stopping: abort requested, waiting for the run to end.
 */
export type AgentChatStatus = 'idle' | 'starting' | 'running' | 'stopping';

/** What happened to a message the user sent. */
export type UserMessageDelivery =
  | 'sending'
  /** Follow-up accepted while a run is open; runs after the current turn. */
  | 'queued'
  | 'delivered'
  /** Queued follow-up that will not run (run aborted, failed, ended first, or the stream was lost). */
  | 'dropped'
  /** Refused or failed to send (see `error`). */
  | 'failed';

export type ToolCallStatus =
  | 'streaming_args'
  | 'running'
  | 'awaiting_approval'
  | 'suspended'
  | 'done'
  | 'error'
  | 'denied'
  /** WID-3: a card whose parked run was stopped; it no longer takes an answer. */
  | 'stopped'
  /** Approved after the run had ended: this client is not connected to the continued run, so no result will arrive here. */
  | 'detached';

/**
 * DM-2: `at` is a client-side display timestamp (a reloaded message's stored `createdAt`). It only
 * positions DM chips in the transcript; it never joins a message sent to the model.
 */
/**
 * TB-363: a task-progress notice (Run Task transition surfaced by the runner/tool fan-out).
 * Its OWN kind — never `tool`, never `reasoning`, never folded into an assistant text bubble —
 * so a chat-detail filter that hides tool/reasoning can never hide a status notice (#344 A6).
 * `stage` is the transition word (started / done / waiting_on_user / needs_review / failed);
 * `text` is the notice line (title + stage, ask/reason when the event carries one).
 */
export interface TaskNoticeItem {
  kind: 'notice';
  id: string;
  noticeKind: 'task-progress';
  stage: string;
  text: string;
  /**
   * TB-HOTFIX-REDACT (§2/MUST-3 / N1a): redacted technical text for the FAILED notice,
   * rendered only inside the [data-error-details] toggle body (React text, escaped).
   * On reload this is `content.metadata.signal.metadata.technical` — the full redacted
   * text Mastra persists (capped at 2000). Not the 120-char attribute-bag copy.
   */
  technical?: string;
  /** TB-HOTFIX-REDACT §2 test seam (same name as #364 FailureBlock): render the open state. */
  detailsOpen?: boolean;
  taskId?: string;
  runId?: string;
  at?: string;
  /**
   * TB-384-FIX2 partial E: inline expansion of the stored (capped, redacted) result for
   * THIS task, filled by the client when "Show full result" is clicked. Kept out of the
   * stored row — it is transient view state carried on the item (mergeHistory-stable).
   */
  resultExpansion?: { loading?: boolean; text: string | null; error?: boolean };
  /**
   * PTTP-4: this done notice woke (or is waking) a result turn. The busy row keys on
   * this flag. A title that happens to contain "Result:" does not.
   */
  resultWake?: boolean;
  /** In-flight transient wake. Rendered as the busy row only, not as a second notice. */
  ephemeral?: boolean;
}

/**
 * PTTP-4 (TB-384 MUST-O): the REAL producer of the transient result-wake marker. When the
 * bridge delivered a transient runner-done-with-result (tool line already landed, so no
 * second notice row is stored), the `chat_task_notice` poke carries `resultWake` — and since
 * no row was persisted, the history merge can never surface it. This reducer turns the poke
 * into exactly one ephemeral notice item (idempotent by taskId+runId; returns the SAME state
 * when that item exists), which AgentChat renders only as the busy row (transcript skips
 * `ephemeral`). The busy-row lifecycle (reply / error / timeout clear) is task-result-busy.
 */
export function appendTaskResultWake(
  state: AgentChatState,
  poke: { taskId?: string; runId?: string },
): AgentChatState {
  const id = `transient-result:${poke.taskId ?? ''}:${poke.runId ?? ''}`;
  if (state.items.some((it) => it.kind === 'notice' && it.id === id)) return state;
  const item: TaskNoticeItem = {
    kind: 'notice',
    id,
    noticeKind: 'task-progress',
    stage: 'done',
    text: '',
    taskId: poke.taskId,
    runId: poke.runId,
    at: new Date().toISOString(),
    resultWake: true,
    ephemeral: true,
  };
  return { ...state, items: [...state.items, item] };
}

/**
 * TB-384-FIX2 partial E: attach (or clear) the inline "Show full result" expansion on the
 * done notice for THIS taskId. Non-matching items keep their object identity, so a poll or
 * another task's expansion never re-renders them.
 */
export function setNoticeResultExpansion(
  state: AgentChatState,
  taskId: string,
  expansion: { loading?: boolean; text: string | null; error?: boolean } | null,
): AgentChatState {
  let changed = false;
  const items = state.items.map((it) => {
    if (it.kind !== 'notice' || it.taskId !== taskId || it.ephemeral) return it;
    const current = (it as TaskNoticeItem).resultExpansion;
    if ((current ?? null) === (expansion ?? null)) return it;
    changed = true;
    const next = { ...it } as TaskNoticeItem;
    if (expansion) next.resultExpansion = expansion;
    else delete next.resultExpansion;
    return next;
  });
  return changed ? { ...state, items } : state;
}

function sameResultExpansion(
  a?: { loading?: boolean; text: string | null; error?: boolean },
  b?: { loading?: boolean; text: string | null; error?: boolean },
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.loading === b.loading && a.text === b.text && a.error === b.error;
}

export type AgentChatItem =
  | { kind: 'user'; id: string; text: string; mode: 'run' | 'followUp' | 'steer'; delivery: UserMessageDelivery; at?: string }
  | TaskNoticeItem
  | { kind: 'assistant'; id: string; text: string; streaming: boolean; at?: string }
  | { kind: 'reasoning'; id: string; text: string; streaming: boolean; at?: string }
  | {
      kind: 'tool';
      id: string;
      name: string;
      argsText: string;
      status: ToolCallStatus;
      result?: string;
      parentMessageId?: string;
      at?: string;
      /**
       * WID-3: a widget answer or dismissal sent from this client for this call: `sending` while the
       * request is out, `sent` once the endpoint resumed the run (the card stays locked until the tool
       * result arrives), `failed` when it was refused (the card can be answered again; `attempts`
       * counts the failures so the card resets).
       */
      widgetSend?: { phase: WidgetSendPhase; attempts: number };
    };

export interface PendingToolDecision {
  toolCallId: string;
  toolName: string;
  reason: 'tool_approval' | 'tool_suspended';
  args: unknown;
}

export type AgentChatErrorKind =
  /** 409: another run or session holds the thread. */
  | 'conflict'
  /** Other non-2xx response (auth, not found, bad input). */
  | 'http'
  /** RUN_ERROR from the agent. */
  | 'run'
  /** The run stream ended without RUN_FINISHED / RUN_ERROR. */
  | 'disconnected'
  /** fetch failed or the body could not be read / parsed. */
  | 'network'
  /** A control request was answered but not applied (e.g. a tool decision with nothing pending). */
  | 'rejected'
  /** The run ended cancelled although this client did not ask to stop it. */
  | 'cancelled'
  /** A tool was approved after the run ended; its progress and result cannot be shown in this chat. */
  | 'detached';

export interface AgentChatError {
  kind: AgentChatErrorKind;
  message: string;
  status?: number;
  /** WID-3: a send refused because this chat's session has a run parked on a card (409). */
  pendingWidget?: ParkedWidget;
}

/**
 * WID-3: a card the session's run is parked on, as reported by the endpoint (`pending` action, or the
 * 409 of a refused send). The run stays parked until the card is answered or dismissed, or the run is
 * stopped; until then a new message is refused.
 */
export interface ParkedWidget {
  /** Thread of the parked run. */
  threadId: string;
  toolCallId: string;
  toolName: string;
  label?: string;
  /** True when the card is on another thread than this chat's. */
  elsewhere: boolean;
}

/** WID-3: a card still waiting on this chat's thread, as the endpoint's `pending` action lists it. */
export interface PendingWidgetCard {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
}

export type AgentRunOutcome = 'success' | 'cancelled' | 'interrupt' | 'error' | 'disconnected';

/** Shown when a run ends cancelled without the user pressing Stop. */
export const RUN_CANCELLED_MESSAGE = 'Run cancelled: the reply was stopped before it finished.';
/** Shown when a tool is approved after its run has ended. */
export const TOOL_DETACHED_MESSAGE =
  'Approved, but this chat is no longer connected to the run, so the tool’s progress and result cannot be shown here.';

export interface AgentChatState {
  status: AgentChatStatus;
  runId: string | null;
  items: AgentChatItem[];
  /** Tool calls waiting for an approve / decline (or a resume of a suspended tool). */
  pendingTools: PendingToolDecision[];
  /** Follow-ups the agent runtime reports as queued (tourbillon.follow_up_queued). */
  runtimeQueuedFollowUps: number;
  /** Queued follow-ups of the current run already marked dropped (the server reports a running total). */
  droppedThisRun: number;
  error: AgentChatError | null;
  lastOutcome: AgentRunOutcome | null;
  /** WID-3: the card the session's run is parked on, when the endpoint reported one (else null). */
  parked: ParkedWidget | null;
  /**
   * STREAM-1: catching up after the page came back (history reload + re-attach to an open run). Brief;
   * the chat stays usable.
   */
  reconnecting?: boolean;
  /** CHAT-PAGE-1: the transcript pager (older stored messages not shown yet). */
  history: TranscriptHistoryState;
  /**
   * CHAT-PAGE-1 (B1): ids of the user messages shown from the store (any page, seeded or merged).
   * These are never this client's own pending sends, so `mergeHistory` does not text-match them
   * against newly stored messages (an older paged-out message with the same text must stay).
   */
  storedUserIds?: ReadonlySet<string>;
}

/** CHAT-PAGE-1: what "Load previous" needs: whether older messages exist, and the page cursor. */
export interface TranscriptHistoryState {
  /** Older stored messages exist before the oldest one shown. */
  hasMore: boolean;
  /** Stored id of the oldest message shown (the `before` cursor of the next page); null before the first page. */
  cursor: string | null;
  /** A "Load previous" request is in flight. */
  loading: boolean;
}

export const initialTranscriptHistory: TranscriptHistoryState = { hasMore: false, cursor: null, loading: false };

export const initialAgentChatState: AgentChatState = {
  status: 'idle',
  runId: null,
  items: [],
  pendingTools: [],
  runtimeQueuedFollowUps: 0,
  droppedThisRun: 0,
  error: null,
  lastOutcome: null,
  parked: null,
  history: initialTranscriptHistory,
};

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

/**
 * DM-2 (B1): the display timestamp of a live item, stamped once when it is created in this page
 * session: the run event's own `timestamp` (epoch ms) when it has one, else the client clock. Lets
 * DM chips interleave with the live tail (mergeDmTranscriptTimeline) instead of timing it as `now`.
 */
export function liveItemAt(event?: Readonly<Record<string, unknown>> | null, now: () => number = Date.now): string {
  const ts = event?.timestamp;
  const ms = typeof ts === 'number' && Number.isFinite(ts) && ts > 0 ? ts : now();
  return new Date(ms).toISOString();
}

function updateItem(
  state: AgentChatState,
  id: string,
  kind: AgentChatItem['kind'],
  fn: (item: any) => AgentChatItem,
): AgentChatState {
  const i = state.items.findIndex((it) => it.id === id && it.kind === kind);
  if (i < 0) return state;
  const items = state.items.slice();
  items[i] = fn(items[i]);
  return { ...state, items };
}

function upsertItem(state: AgentChatState, item: AgentChatItem): AgentChatState {
  const i = state.items.findIndex((it) => it.id === item.id && it.kind === item.kind);
  if (i >= 0) return state;
  return { ...state, items: [...state.items, item] };
}

/**
 * STREAM-1: adds the item, or (same kind and id already shown) restarts it from `item`, keeping its
 * place and any widget answer state. Used for the START events: a run re-attached after a lost stream
 * replays its events from RUN_STARTED, so each message / tool call streams again from its start.
 */
function restartItem(state: AgentChatState, item: AgentChatItem): AgentChatState {
  const i = state.items.findIndex((it) => it.id === item.id && it.kind === item.kind);
  if (i < 0) return { ...state, items: [...state.items, item] };
  const items = state.items.slice();
  const prev = items[i] as AgentChatItem & { widgetSend?: unknown };
  items[i] = {
    ...item,
    // DM-2 (B1): stamped once; a replayed START keeps the item's original place in time.
    ...(prev.at ? { at: prev.at } : {}),
    ...(prev.kind === 'tool' && prev.widgetSend ? { widgetSend: prev.widgetSend } : {}),
  } as AgentChatItem;
  return { ...state, items };
}

function closeStreaming(items: AgentChatItem[]): AgentChatItem[] {
  return items.map((it) =>
    (it.kind === 'assistant' || it.kind === 'reasoning') && it.streaming ? { ...it, streaming: false } : it,
  );
}

function setDelivery(
  items: AgentChatItem[],
  pick: (it: Extract<AgentChatItem, { kind: 'user' }>) => boolean,
  delivery: UserMessageDelivery,
): AgentChatItem[] {
  return items.map((it) => (it.kind === 'user' && pick(it) ? { ...it, delivery } : it));
}

/**
 * Marks queued follow-ups dropped until `total` of this run's have been marked. The endpoint
 * reports a running total (abort response `droppedFollowUps`, `tourbillon.follow_up_dropped`),
 * and the turns that did not run are always the newest queued ones.
 */
export function markDroppedFollowUps(state: AgentChatState, total: number): AgentChatState {
  let need = Math.max(0, Math.floor(total) - state.droppedThisRun);
  if (need === 0) return state;
  const items = state.items.slice();
  let marked = 0;
  for (let i = items.length - 1; i >= 0 && need > 0; i--) {
    const it = items[i];
    if (it.kind === 'user' && it.mode === 'followUp' && it.delivery === 'queued') {
      items[i] = { ...it, delivery: 'dropped' };
      need--;
      marked++;
    }
  }
  return { ...state, items, droppedThisRun: state.droppedThisRun + marked };
}

/** The run is over (RUN_FINISHED / RUN_ERROR / lost): close it out. */
export function endRun(
  state: AgentChatState,
  outcome: AgentRunOutcome,
  error: AgentChatError | null = null,
): AgentChatState {
  // Follow-ups still queued: on success they ran inside this run (the endpoint reports the ones that
  // did not, before RUN_FINISHED); otherwise they will not run. Messages still 'sending' are settled
  // by the client when their control answer arrives.
  const queuedTo: UserMessageDelivery = outcome === 'success' || outcome === 'interrupt' ? 'delivered' : 'dropped';
  let items = closeStreaming(state.items);
  items = setDelivery(items, (it) => it.delivery === 'queued', queuedTo);
  // A cancelled run the user did not stop (no Stop pressed, so not 'stopping') is reported.
  const unrequestedCancel: AgentChatError | null =
    outcome === 'cancelled' && state.status !== 'stopping' ? { kind: 'cancelled', message: RUN_CANCELLED_MESSAGE } : null;
  return {
    ...state,
    status: 'idle',
    items,
    pendingTools: outcome === 'interrupt' ? state.pendingTools : [],
    runtimeQueuedFollowUps: 0,
    droppedThisRun: 0,
    error:
      error ??
      unrequestedCancel ??
      (outcome === 'cancelled' || outcome === 'success' || outcome === 'interrupt' ? null : state.error),
    lastOutcome: outcome,
  };
}

/** Applies one event of the open run stream. */
export function applyRunEvent(state: AgentChatState, event: AguiClientEvent): AgentChatState {
  switch (event.type) {
    case 'RUN_STARTED':
      return {
        ...state,
        // A run started, so the session is no longer parked on a card.
        parked: null,
        status: state.status === 'stopping' ? 'stopping' : 'running',
        runId: str(event.runId) ?? state.runId,
        error: null,
        droppedThisRun: 0,
        items: setDelivery(state.items, (it) => it.mode === 'run' && it.delivery === 'sending', 'delivered'),
      };
    case 'TEXT_MESSAGE_START': {
      // STREAM-1: a START for an item already shown (a re-attached run replays from RUN_STARTED, so
      // the message streams again from its start) restarts it instead of appending a second copy.
      const id = str(event.messageId);
      return id ? restartItem(state, { kind: 'assistant', id, text: '', streaming: true, at: liveItemAt(event) }) : state;
    }
    case 'TEXT_MESSAGE_CONTENT': {
      const id = str(event.messageId);
      const delta = typeof event.delta === 'string' ? event.delta : '';
      if (!id || !delta) return state;
      const s = upsertItem(state, { kind: 'assistant', id, text: '', streaming: true, at: liveItemAt(event) });
      return updateItem(s, id, 'assistant', (it) => ({ ...it, text: it.text + delta }));
    }
    case 'TEXT_MESSAGE_END': {
      const id = str(event.messageId);
      return id ? updateItem(state, id, 'assistant', (it) => ({ ...it, streaming: false })) : state;
    }
    case 'REASONING_MESSAGE_START': {
      const id = str(event.messageId);
      return id ? restartItem(state, { kind: 'reasoning', id, text: '', streaming: true, at: liveItemAt(event) }) : state;
    }
    case 'REASONING_MESSAGE_CONTENT': {
      const id = str(event.messageId);
      const delta = typeof event.delta === 'string' ? event.delta : '';
      if (!id || !delta) return state;
      const s = upsertItem(state, { kind: 'reasoning', id, text: '', streaming: true, at: liveItemAt(event) });
      return updateItem(s, id, 'reasoning', (it) => ({ ...it, text: it.text + delta }));
    }
    case 'REASONING_MESSAGE_END': {
      const id = str(event.messageId);
      return id ? updateItem(state, id, 'reasoning', (it) => ({ ...it, streaming: false })) : state;
    }
    case 'TOOL_CALL_START': {
      const id = str(event.toolCallId);
      if (!id) return state;
      const parentMessageId = str(event.parentMessageId);
      return restartItem(state, {
        kind: 'tool',
        id,
        name: str(event.toolCallName) ?? 'tool',
        argsText: '',
        status: 'streaming_args',
        ...(parentMessageId ? { parentMessageId } : {}),
        at: liveItemAt(event),
      });
    }
    case 'TOOL_CALL_ARGS': {
      const id = str(event.toolCallId);
      const delta = typeof event.delta === 'string' ? event.delta : '';
      if (!id || !delta) return state;
      return updateItem(state, id, 'tool', (it) => ({ ...it, argsText: it.argsText + delta }));
    }
    case 'TOOL_CALL_END': {
      const id = str(event.toolCallId);
      if (!id) return state;
      return updateItem(state, id, 'tool', (it) =>
        it.status === 'streaming_args' ? { ...it, status: 'running' } : it,
      );
    }
    case 'TOOL_CALL_RESULT': {
      const id = str(event.toolCallId);
      if (!id) return state;
      const meta = (event.metadata ?? {}) as { isError?: unknown; denied?: unknown };
      const status: ToolCallStatus = meta.denied === true ? 'denied' : meta.isError === true ? 'error' : 'done';
      const content = typeof event.content === 'string' ? event.content : '';
      const s = updateItem(state, id, 'tool', (it) => ({ ...it, status, result: content }));
      return {
        ...s,
        pendingTools: s.pendingTools.filter((p) => p.toolCallId !== id),
        parked: s.parked?.toolCallId === id ? null : s.parked,
      };
    }
    case 'CUSTOM':
      return applyCustom(state, event);
    case 'RUN_FINISHED': {
      const outcome = (event.outcome ?? {}) as { type?: unknown };
      const type =
        outcome.type === 'cancelled' ? 'cancelled' : outcome.type === 'interrupt' ? 'interrupt' : 'success';
      return endRun(state, type);
    }
    case 'RUN_ERROR':
      return endRun(state, 'error', {
        kind: 'run',
        message: str(event.message) ?? 'Agent run failed',
      });
    default:
      // STATE_*, MESSAGES_SNAPSHOT, STEP_*, REASONING_START/END: not used by this endpoint's client yet.
      return state;
  }
}

function applyCustom(state: AgentChatState, event: AguiClientEvent): AgentChatState {
  const value = (event.value ?? {}) as Record<string, unknown>;
  switch (event.name) {
    case AGUI_CLIENT_CUSTOM.toolApprovalRequired:
    case AGUI_CLIENT_CUSTOM.toolSuspended: {
      const toolCallId = str(value.toolCallId);
      if (!toolCallId) return state;
      const reason = event.name === AGUI_CLIENT_CUSTOM.toolApprovalRequired ? 'tool_approval' : 'tool_suspended';
      const s = updateItem(state, toolCallId, 'tool', (it) => ({
        ...it,
        status: reason === 'tool_approval' ? 'awaiting_approval' : 'suspended',
      }));
      return {
        ...s,
        pendingTools: [
          ...s.pendingTools.filter((p) => p.toolCallId !== toolCallId),
          { toolCallId, toolName: str(value.toolName) ?? 'tool', reason, args: value.args ?? null },
        ],
      };
    }
    case AGUI_CLIENT_CUSTOM.followUpQueued:
      return { ...state, runtimeQueuedFollowUps: typeof value.count === 'number' ? value.count : 0 };
    case AGUI_CLIENT_CUSTOM.followUpDropped:
      return typeof value.count === 'number' ? markDroppedFollowUps(state, value.count) : state;
    default:
      return state;
  }
}

export type WidgetSendPhase = 'sending' | 'sent' | 'failed';

/** WID-3: records the send state of a widget answer / dismissal on its tool item. */
export function setWidgetSend(state: AgentChatState, toolCallId: string, phase: WidgetSendPhase): AgentChatState {
  return updateItem(state, toolCallId, 'tool', (it) => ({
    ...it,
    widgetSend: { phase, attempts: (it.widgetSend?.attempts ?? 0) + (phase === 'failed' ? 1 : 0) },
  }));
}

function parkedFrom(value: unknown, threadId: string): ParkedWidget | null {
  const v = value as Record<string, unknown> | null | undefined;
  if (!v || typeof v !== 'object') return null;
  const thread = str(v.threadId);
  const toolCallId = str(v.toolCallId);
  const toolName = str(v.toolName);
  if (!thread || !toolCallId || !toolName) return null;
  const label = str(v.label);
  return { threadId: thread, toolCallId, toolName, ...(label ? { label } : {}), elsewhere: thread !== threadId };
}

/** WID-3: reads the `pendingWidget` of a refused send (409 body) for the chat on `threadId`. */
export function parkedWidgetFromBody(body: unknown, threadId: string): ParkedWidget | null {
  return parkedFrom((body as { pendingWidget?: unknown } | null | undefined)?.pendingWidget, threadId);
}

/** WID-3: records the card the session's run is parked on (null: not parked). */
export function setParked(state: AgentChatState, parked: ParkedWidget | null): AgentChatState {
  return { ...state, parked };
}

/**
 * WID-3: shows again the cards still waiting on this chat's thread (endpoint `pending` action), e.g.
 * after a reload: each becomes a suspended tool item the user can answer or dismiss. Cards already
 * shown are marked suspended again unless they have a result; `parked` is replaced by the reported one.
 */
export function restorePendingWidgets(
  state: AgentChatState,
  value: { widgets?: unknown; parked?: unknown },
  threadId: string,
): AgentChatState {
  let s = state;
  const widgets = Array.isArray(value.widgets) ? value.widgets : [];
  for (const raw of widgets) {
    const w = raw as Partial<PendingWidgetCard> | null;
    const toolCallId = str(w?.toolCallId);
    const toolName = str(w?.toolName);
    const args = w?.args;
    if (!toolCallId || !toolName || !args || typeof args !== 'object' || Array.isArray(args)) continue;
    const existing = s.items.find((it) => it.kind === 'tool' && it.id === toolCallId) as
      | Extract<AgentChatItem, { kind: 'tool' }>
      | undefined;
    if (existing && existing.result !== undefined) continue;
    s = existing
      ? updateItem(s, toolCallId, 'tool', (it) => ({ ...it, status: 'suspended' }))
      : {
          ...s,
          items: [...s.items, { kind: 'tool', id: toolCallId, name: toolName, argsText: JSON.stringify(args), status: 'suspended' }],
        };
    s = {
      ...s,
      pendingTools: [
        ...s.pendingTools.filter((p) => p.toolCallId !== toolCallId),
        { toolCallId, toolName, reason: 'tool_suspended', args },
      ],
    };
  }
  return { ...s, parked: parkedFrom(value.parked, threadId) };
}

/**
 * P0 (agent switch): shows the thread's persisted messages (thread-history.ts) before what this client
 * already holds. Items this client already has (same kind and id, e.g. a run that started before the
 * history arrived) are kept as they are; the rest of the state is unchanged.
 */
export function seedHistory(state: AgentChatState, history: readonly AgentChatItem[]): AgentChatState {
  if (history.length === 0) return state;
  const have = new Set(state.items.map(itemKey));
  const earlier = history.filter((it) => !have.has(itemKey(it)));
  const storedUserIds = withStoredUserIds(state, history);
  if (earlier.length === 0) return storedUserIds === state.storedUserIds ? state : { ...state, storedUserIds };
  return { ...state, items: [...earlier, ...state.items], storedUserIds };
}

const itemKey = (it: AgentChatItem) => `${it.kind}\u0000${it.id}`;

function sameItemRefs(a: readonly AgentChatItem[], b: readonly AgentChatItem[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function sameWidgetSend(
  a: { phase: WidgetSendPhase; attempts: number } | undefined,
  b: { phase: WidgetSendPhase; attempts: number } | undefined,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.phase === b.phase && a.attempts === b.attempts;
}

/**
 * #373: a freshly parsed history row is the same transcript row when every field matches.
 * The merge then keeps the object already on screen so a no-op poll does not re-render it.
 */
function chatItemEqual(a: AgentChatItem, b: AgentChatItem): boolean {
  if (a === b) return true;
  if (a.kind !== b.kind || a.id !== b.id || a.at !== b.at) return false;
  switch (a.kind) {
    case 'user':
      return b.kind === 'user' && a.text === b.text && a.mode === b.mode && a.delivery === b.delivery;
    case 'assistant':
      return b.kind === 'assistant' && a.text === b.text && a.streaming === b.streaming;
    case 'reasoning':
      return b.kind === 'reasoning' && a.text === b.text && a.streaming === b.streaming;
    case 'notice':
      return (
        b.kind === 'notice' &&
        a.noticeKind === b.noticeKind &&
        a.stage === b.stage &&
        a.text === b.text &&
        a.technical === b.technical &&
        a.detailsOpen === b.detailsOpen &&
        a.taskId === b.taskId &&
        a.runId === b.runId &&
        a.resultWake === b.resultWake &&
        a.ephemeral === b.ephemeral &&
        sameResultExpansion(a.resultExpansion, b.resultExpansion)
      );
    case 'tool':
      return (
        b.kind === 'tool' &&
        a.name === b.name &&
        a.argsText === b.argsText &&
        a.status === b.status &&
        a.result === b.result &&
        a.parentMessageId === b.parentMessageId &&
        sameWidgetSend(a.widgetSend, b.widgetSend)
      );
    default:
      return false;
  }
}

/** Prefer the row already shown when the parsed copy has the same contents. */
function reuseShownItem(shown: AgentChatItem | undefined, chosen: AgentChatItem): AgentChatItem {
  if (!shown || shown === chosen) return chosen;
  return chatItemEqual(shown, chosen) ? shown : chosen;
}

/**
 * Pager object for a history merge. Once a cursor is shown, the page's pager is ignored (the
 * original rule). Before that, an unchanged pager keeps the same object.
 */
function historyAfterPage(
  current: TranscriptHistoryState,
  pager: { hasMore: boolean; cursor: string | null },
): TranscriptHistoryState {
  if (current.cursor !== null) return current;
  if (current.hasMore === pager.hasMore && current.cursor === pager.cursor) return current;
  return { hasMore: pager.hasMore, cursor: pager.cursor, loading: current.loading };
}

/** CHAT-PAGE-1 (B1): `state.storedUserIds` plus the user messages of `history` (same set when none are new). */
function withStoredUserIds(state: AgentChatState, history: readonly AgentChatItem[]): ReadonlySet<string> | undefined {
  const prev = state.storedUserIds;
  let next: Set<string> | undefined;
  for (const it of history) {
    if (it.kind !== 'user' || prev?.has(it.id) || next?.has(it.id)) continue;
    next ??= new Set(prev);
    next.add(it.id);
  }
  return next ?? prev;
}

/**
 * WID-3: the parked run was stopped (or was no longer running): its cards on this thread no longer
 * take an answer. They stay shown, locked; `parked` is cleared.
 */
export function releaseParkedWidgets(state: AgentChatState): AgentChatState {
  const parkedHere = state.parked && !state.parked.elsewhere ? state.parked.toolCallId : undefined;
  const ids = new Set(state.pendingTools.filter((p) => p.reason === 'tool_suspended').map((p) => p.toolCallId));
  if (parkedHere) ids.add(parkedHere);
  return {
    ...state,
    parked: null,
    pendingTools: state.pendingTools.filter((p) => !ids.has(p.toolCallId)),
    items: state.items.map((it) =>
      it.kind === 'tool' && ids.has(it.id) && it.status === 'suspended' ? { ...it, status: 'stopped' } : it,
    ),
  };
}


/**
 * STREAM-1: the page came back (tab shown again, back online): shows the thread's persisted messages
 * as they are now, so anything written while the stream was lost appears in place.
 *
 * The result is the history, in order, followed by what this client holds that is not in it (a reply
 * still streaming, a message that failed to send). A message this client sent shows with its own id
 * until it is persisted; it is then replaced by its stored copy (the first newly persisted user message
 * with the same text). Only this client's own sends are matched by text: a user message shown from the
 * store (`storedUserIds`, e.g. an older page not in `history`) is never replaced (CHAT-PAGE-1 B1). Unlike `seedHistory` (chat opening, nothing shown yet), newer persisted messages
 * land after the ones already shown, not before them.
 *
 * #373: when the parsed page has the same ids, order and contents as what is already shown, this
 * returns `state` (and the same item objects). The 4s notice poll then does not notify subscribers.
 */
export function mergeHistory(state: AgentChatState, history: readonly AgentChatItem[]): AgentChatState {
  if (history.length === 0) return state;
  const local = new Set(state.items.map(itemKey));
  const inHistory = new Set(history.map(itemKey));
  /** Persisted user messages not shown yet, by text: candidates for this client's own sends. */
  const fresh = new Map<string, number>();
  for (const it of history) {
    if (it.kind === 'user' && !local.has(itemKey(it))) fresh.set(it.text, (fresh.get(it.text) ?? 0) + 1);
  }
  const stored = state.storedUserIds;
  const rest: AgentChatItem[] = [];
  for (const it of state.items) {
    if (inHistory.has(itemKey(it))) continue;
    if (it.kind === 'user' && it.delivery !== 'failed' && !stored?.has(it.id)) {
      const n = fresh.get(it.text) ?? 0;
      if (n > 0) {
        fresh.set(it.text, n - 1);
        continue;
      }
    }
    rest.push(it);
  }
  // The stored copy wins, except a tool call without a stored result that this client shows waiting
  // (approval, card) or finished: that state is newer than the store's. A parsed row whose contents
  // match the row already shown keeps that object (#373).
  const shown = new Map(state.items.map((it) => [itemKey(it), it] as const));
  const merged = history.map((it) => {
    const mine = shown.get(itemKey(it));
    const chosen: AgentChatItem =
      it.kind === 'tool' && mine?.kind === 'tool' && it.result === undefined
        ? mine.status === 'running' || mine.status === 'streaming_args'
          ? it
          : mine
        : it;
    return reuseShownItem(mine, chosen);
  });
  const items = [...merged, ...rest];
  const storedUserIds = withStoredUserIds(state, history);
  if (storedUserIds === state.storedUserIds && sameItemRefs(items, state.items)) return state;
  return { ...state, items, storedUserIds };
}

/**
 * STREAM-1 × CHAT-PAGE-1: on resume only the newest page of the thread is reloaded. Shown items older
 * than that page (pages added with "Load previous", or messages that dropped out of the newest window
 * while the stream was lost) stay in front of it, in order; otherwise the merge is `mergeHistory`
 * (stored copy wins, this client's own sends are replaced by their stored copies). When none of the shown items is in the page although a page
 * was shown before (more than a page was written meanwhile), the transcript restarts at the page, with
 * this client's own undelivered sends kept, and the pager moves to it so "Load previous" fills the gap.
 */
export function mergeHistoryPage(
  state: AgentChatState,
  page: readonly AgentChatItem[],
  pager: { hasMore: boolean; cursor: string | null },
): AgentChatState {
  if (page.length === 0) return state;
  const inPage = new Set(page.map(itemKey));
  const at = state.items.findIndex((it) => inPage.has(itemKey(it)));
  if (at < 0 && state.history.cursor !== null) {
    const mine = state.items.filter((it) => it.kind === 'user' && it.delivery !== 'delivered');
    return {
      ...mergeHistory({ ...state, items: mine }, page),
      history: { hasMore: pager.hasMore, cursor: pager.cursor, loading: state.history.loading },
    };
  }
  const merged = mergeHistory(state, page);
  const history = historyAfterPage(state.history, pager);
  if (at <= 0) {
    // #373: an unchanged page must not allocate a new state (the idle notice poll).
    if (merged === state && history === state.history) return state;
    if (history === state.history) return merged;
    return { ...merged, history };
  }
  // mergeHistory gives [page…, rest…]; what was shown before the page's oldest item moves back in front.
  const before = new Set(state.items.slice(0, at));
  const rest = merged.items.slice(page.length);
  const older = rest.filter((it) => before.has(it));
  const after = rest.filter((it) => !before.has(it));
  const rebuilt = [...older, ...merged.items.slice(0, page.length), ...after];
  // mergeHistory lists the page first, then older rows. Putting those rows back in front allocates
  // an array even when every object is the one already shown; keep that array.
  const items = sameItemRefs(rebuilt, state.items)
    ? state.items
    : sameItemRefs(rebuilt, merged.items)
      ? merged.items
      : rebuilt;
  if (items === state.items && history === state.history && merged.storedUserIds === state.storedUserIds) return state;
  if (items === merged.items && history === state.history) return merged;
  return { ...merged, items, history };
}

/**
 * STREAM-1: after the page came back, the endpoint has no open run for this chat any more (it ended
 * while the stream was lost): settle what was left running here. Follow-ups still queued here did not
 * reach the history (mergeHistory replaced the ones that ran), so they did not run.
 */
export function settleAfterResume(state: AgentChatState): AgentChatState {
  const lost = state.error?.kind === 'disconnected';
  if (state.status === 'idle' && !lost && !state.items.some((it) => it.kind === 'user' && it.delivery === 'queued')) {
    return state;
  }
  let items = closeStreaming(state.items);
  items = setDelivery(items, (it) => it.delivery === 'queued', 'dropped');
  return {
    ...state,
    status: 'idle',
    items,
    runtimeQueuedFollowUps: 0,
    droppedThisRun: 0,
    error: lost ? null : state.error,
  };
}
