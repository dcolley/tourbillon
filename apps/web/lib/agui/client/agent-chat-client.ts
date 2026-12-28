/**
 * AGUI-1b: client state machine for POST /api/agui/[agentId] (the AGUI-1 endpoint).
 *
 * One client per (agent, thread). It matches the endpoint's run model:
 * - `send()` while idle starts a run (action `run`); the response is the run's SSE stream, read until
 *   RUN_FINISHED / RUN_ERROR. A stream that ends without either is a lost connection (`disconnected`).
 * - `send()` while a run is open sends a follow-up (action `followUp`). The endpoint queues it on the
 *   open run and answers with a short control stream (`tourbillon.control` `{ accepted, queued }`); the
 *   turn then streams on the open run. Follow-ups that will not run are reported by the endpoint
 *   (`tourbillon.follow_up_dropped` / abort `droppedFollowUps`) and marked `dropped` here.
 * - `steer()` redirects the open run (action `steer`); `abort()` asks the endpoint to stop it (action
 *   `abort`) and falls back to closing the stream (the endpoint aborts the run on disconnect) if the
 *   abort is refused or the run does not end in time.
 * - `respondToTool()` sends a tool approval decision (action `toolApproval`).
 * - 409s: control requests answered "retry shortly" (the run is still being claimed) are retried a
 *   few times; any other 409 (another run or session holds the thread) is surfaced as a `conflict`
 *   error and the message is kept as `failed` so the UI can offer it again.
 * - A response to a control request can also be a full run (a follow-up / steer reaching an idle
 *   session starts a turn); it is detected from the first events and adopted as the open run.
 *
 * WID-1 seam: `tools` (frontend tool definitions sent as RunAgentInput.tools) and `onRunEvent` (every
 * run event after the state update).
 * WID-3: `answerWidget()` / `dismissWidget()` answer a suspended widget call with an AG-UI `resume`
 * entry; the endpoint validates the answer and resumes the run on a new stream, which is adopted here.
 * WID-3 parked cards: the run stays parked while a card waits (its stream has ended on an interrupt).
 * `restorePending()` (called when the chat opens) asks the endpoint for the cards still waiting on this
 * thread and shows them again; a send refused because the run is parked on a card records the card in
 * `parked` (409 `pendingWidget`); `abort()` with no run stream open stops a parked run (action `abort`
 * on the parked run's thread).
 * P0 (agent switch): `loadHistory()` (called when the chat opens, before `restorePending()`) fetches the
 * thread's persisted messages and shows them, so a chat opened again shows the conversation up to now.
 * STREAM-1: closing a run stream (dispose, a lost connection, a backgrounded iPad tab) does not stop the
 * run on the endpoint; only `abort()` does. `open()` re-attaches to this session's run if one is still
 * open on the thread (action `attach`: the run's events so far, then live), and `resume()` (called when
 * the page is shown again or comes back online) reloads the history, merges it into what is shown and
 * re-attaches.
 * CHAT-RECONNECT: a run stream adopted by `attach` that dies without a terminal event (the reconnect
 * itself dropping, e.g. iPad Safari's network wake-up) is re-attached on a bounded schedule
 * (`reconnect`: attempts × delayMs) instead of reporting a lost connection; the disconnect is shown
 * only once that budget is spent, and a later `resume()` starts a fresh budget. `resume()` also
 * restores the cards still waiting on the thread before it resolves, so a parked question is
 * answerable again with no sticky "connection lost".
 * CHAT-PAGE-1: `loadHistory()` loads only the newest page (ASSISTANT_TRANSCRIPT_PAGE_SIZE messages);
 * `loadPrevious()` prepends the page before the oldest message shown (state.history: hasMore, cursor).
 */
import type { ChatDashboardContext } from '@/lib/chat/dashboard-context';
import { readAguiEvents, type AguiClientEvent } from './sse';
import {
  AGUI_CLIENT_CUSTOM,
  applyRunEvent,
  appendTaskResultWake,
  endRun,
  initialAgentChatState,
  liveItemAt,
  markDroppedFollowUps,
  markRunItemFailed,
  mergeHistoryPage,
  parkedWidgetFromBody,
  releaseParkedWidgets,
  restorePendingWidgets,
  seedHistory,
  setParked,
  settleAfterResume,
  setNoticeResultExpansion,
  setWidgetSend,
  TOOL_DETACHED_MESSAGE,
  type AgentChatError,
  type AgentChatItem,
  type AgentChatState,
} from './chat-state';
import { chatItemsFromStoredMessages, fetchThreadHistoryPage } from './thread-history';
import { classifyAgentError, classifySendError } from './send-error';
import { MAX_QUEUED } from '@/components/assistant/composer/queue';
import { ASSISTANT_TRANSCRIPT_PAGE_SIZE } from '@/lib/assistant/transcript-page';

export type AguiAction = 'run' | 'steer' | 'followUp' | 'abort' | 'toolApproval' | 'pending' | 'attach';

/** AG-UI tool definition (RunAgentInput.tools). */
export interface AguiTool {
  name: string;
  description: string;
  parameters?: unknown;
}

export interface AgentChatClientOptions {
  /** Agent id or url key, as in /api/agui/[agentId]. */
  agentId: string;
  /** Mastra memory thread id (from the assistant thread API; the endpoint never creates one). */
  threadId: string;
  resourceId?: string;
  sessionScope?: string;
  context?: ChatDashboardContext;
  /** Defaults to `/api/agui/<agentId>`. */
  endpoint?: string;
  fetch?: typeof fetch;
  /** WID-1 seam: frontend tools sent with each run. */
  tools?: AguiTool[];
  /** WID-1 seam: called for every event of the open run, after the state update. */
  onRunEvent?: (event: AguiClientEvent) => void;
  newId?: () => string;
  /** Retries for control requests answered 409 "retry shortly". */
  retry?: { attempts: number; delayMs: number };
  /** After an accepted abort, how long to wait for the run to end before closing the stream. */
  abortTimeoutMs?: number;
  /** CHAT-PAGE-1: messages per transcript page (default ASSISTANT_TRANSCRIPT_PAGE_SIZE). */
  historyPageSize?: number;
  /**
   * CHAT-RECONNECT: attempts and base delay (ms) for re-attaching when a run stream adopted by
   * `attach` ends without RUN_FINISHED / RUN_ERROR (a dropped reconnect after a backgrounded tab).
   */
  reconnect?: { attempts: number; delayMs: number };
  /**
   * TB-363 (R2): bounded retry plan for the history merge triggered by a `chat_task_notice`
   * poke (the persisted signal row lands just after the poke). `delaysMs` (per attempt) wins
   * over `delayMs`; tests inject zeros for determinism.
   */
  noticeRefresh?: NoticeRefreshPlan;
  /**
   * TB-363 (R2 / A1 open-page): while the thread is idle the client re-merges the stored
   * transcript every N ms, so a notice persisted by the bridge (or a tool move) shows in the
   * OPEN page with no user prompt and no reload. Keyed upsert by stored message id makes the
   * poll idempotent (A4.3). 0 disables (tests); Node timers are unref'd so a never-disposed
   * client can never pin a process.
   */
  noticePollMs?: number;
  /**
   * TB-364 (A21/A22/S1/S4): automatic-retry backoff. `delaysMs` replaces the ruled 2 s/5 s/12 s
   * schedule; `schedule` is the fake clock (tests NEVER sleep for real — it returns a cancel fn);
   * `random` is the jitter source (default jitter additive ≤ 20 %, never below `Retry-After`);
   * `log` receives one structured line per AUTOMATIC attempt (attempt n of cap + category, never
   * message text, never the key).
   */
  backoff?: {
    delaysMs?: number[];
    schedule?: (fn: () => void, ms: number) => () => void;
    random?: () => number;
    log?: (line: string) => void;
  };
}

/** TB-363: retry plan for the notice-refresh merge (see AgentChatClientOptions.noticeRefresh). */
export interface NoticeRefreshPlan {
  attempts: number;
  delayMs?: number;
  delaysMs?: number[];
}

/** Per-message options for send / steer. */
export interface AgentChatSendOptions {
  /** UI-3: page context sent with this message only (overrides the client's `context`). */
  context?: ChatDashboardContext;
}

/** AG-UI `resume` entry (RunAgentInput.resume). */
export interface AguiResumeInput {
  interruptId: string;
  status: 'resolved' | 'cancelled';
  payload?: unknown;
}

/** Shown when a widget answer reaches a card that is no longer waiting (answered elsewhere or ended). */
export const WIDGET_NOT_PENDING_MESSAGE = 'This card is no longer waiting for an answer.';

export type AgentChatResult =
  | { ok: true; value?: Record<string, unknown> }
  | { ok: false; error: AgentChatError };

class RequestFailed extends Error {
  constructor(readonly error: AgentChatError) {
    super(error.message);
  }
}

interface OpenRun {
  token: number;
  ac: AbortController;
  runId: string;
  done: Promise<void>;
  /** Set when this client closed the stream itself (abort fallback / dispose). */
  closedLocally?: 'abort' | 'dispose' | 'superseded';
  /** True when this run was adopted from an `attach` response (CHAT-RECONNECT: a drop re-attaches). */
  attached?: boolean;
  /** TB-364: the user item this client's send/retry started this run for (failure marking + flush). */
  ownedItemId?: string;
}

/** TB-364 (A21, PM Q3 ruled): capped automatic backoff — 2 s / 5 s / 12 s, at most 3 automatic attempts. */
const DEFAULT_BACKOFF_DELAYS_MS = [2000, 5000, 12000];
const AUTO_RETRY_CAP = 3;
/** TB-364 (A21): a `Retry-After` longer than this is stated in the copy instead of scheduled. */
const MAX_AUTO_RETRY_AFTER_MS = 60_000;
/** TB-364 (S1): default jitter is additive and ≤ 20 % of the base delay. */
const DEFAULT_JITTER_FRACTION = 0.2;

type Decision = { mode: 'control'; value: Record<string, unknown> } | { mode: 'run' } | { mode: 'empty' };

const RETRY_SHORTLY = /retry shortly/i;
/** CHAT-RECONNECT: default re-attach budget for a dropped attached stream. */
const DEFAULT_RECONNECT = { attempts: 3, delayMs: 500 };
/** TB-363: poke → merge now, then again as the row lands (bridge wake + persist is async). */
const DEFAULT_NOTICE_REFRESH: NoticeRefreshPlan = { attempts: 4, delaysMs: [0, 250, 750, 1500] };
/** TB-363: idle open-page refresh interval for bridge-persisted notices. */
const DEFAULT_NOTICE_POLL_MS = 4000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function defaultId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  return `id-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

async function errorBody(res: Response): Promise<{ message: string; body: unknown }> {
  let body: unknown = null;
  try {
    body = await res.json();
    const error = (body as { error?: unknown } | null)?.error;
    if (typeof error === 'string' && error) return { message: error, body };
  } catch {
    /* not JSON */
  }
  return { message: `Request failed (${res.status})`, body };
}

/** `forwardedProps.tourbillon` additions for one message. */
function messageExtra(opts: AgentChatSendOptions): Record<string, unknown> | undefined {
  return opts.context ? { context: opts.context } : undefined;
}

export class AgentChatClient {
  private state: AgentChatState = initialAgentChatState;
  private readonly listeners = new Set<() => void>();
  private readonly opts: AgentChatClientOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly newId: () => string;
  private active: OpenRun | null = null;
  private starting: Promise<unknown> | null = null;
  private tokens = 0;
  private disposed = false;
  private resuming: Promise<AgentChatResult> | null = null;
  /** CHAT-RECONNECT: consecutive adopted-attach streams lost so far (reset by resume / a finished run). */
  private attachLosses = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  /** TB-363: a notice poke arrived while a run was open — merge when the run settles. */
  private pendingNotice = false;
  /** TB-363: a notice-refresh merge is in flight (one at a time). */
  private noticeMerging = false;
  /** TB-363: idle open-page notice poll (see noticePollMs). */
  private noticeTimer: ReturnType<typeof setInterval> | undefined;
  /** S-3 (#363 softs): hidden-tab poll skip; bound handler kept for removal on dispose. */
  private visibilityHandler: (() => void) | undefined;
  /** TB-364 (A8): one in-flight Retry attempt per item (concurrent clicks share it). */
  private readonly retryInFlight = new Map<string, Promise<AgentChatResult>>();
  /** TB-364 (A31): Retries pressed while a run is open; drained once, in order, when it ends. */
  private readonly deferredRetries = new Map<string, { providerId: string; modelId: string } | null>();
  /** TB-364 (A10/A14/A21): items with an automatic attempt already scheduled / refused this session. */
  private readonly autoScheduled = new Set<string>();
  /** TB-364 (A22): pending backoff timers, cancelable, all cleared on dispose. */
  private readonly autoTimers = new Map<string, () => void>();

  constructor(opts: AgentChatClientOptions) {
    this.opts = opts;
    this.fetchImpl = opts.fetch ?? ((...args) => fetch(...args));
    this.newId = opts.newId ?? defaultId;
    // TB-363 (A1 open page): idle refresh so bridge-persisted notices land without a prompt.
    const pollMs = opts.noticePollMs ?? DEFAULT_NOTICE_POLL_MS;
    if (pollMs > 0) {
      this.noticeTimer = setInterval(() => this.noticePollTick(), pollMs);
      // Node returns a Timeout; unref so a leaked client cannot hold the process open.
      (this.noticeTimer as unknown as { unref?: () => void })?.unref?.();
      // S-3 (#363 softs): a hidden tab does not poll at all (cost backs off to zero);
      // becoming visible refreshes immediately so notices missed while hidden land at once.
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        this.visibilityHandler = () => {
          if (!document.hidden) this.noticePollTick();
        };
        document.addEventListener('visibilitychange', this.visibilityHandler);
      }
    }
  }

  /** TB-363: one idle-notice poll tick (extracted so tests can drive it directly). */
  private noticePollTick(): void {
    if (this.disposed || this.active || this.starting || this.noticeMerging) return;
    if (typeof document !== 'undefined' && document.hidden) return; // S-3: hidden tabs skip.
    void this.loadHistory('merge');
  }

  // ---- store ----

  getState = (): AgentChatState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  private set(next: AgentChatState) {
    if (this.disposed || next === this.state) return;
    this.state = next;
    for (const l of [...this.listeners]) l();
  }

  private update(fn: (s: AgentChatState) => AgentChatState) {
    this.set(fn(this.state));
  }

  /**
   * TB-384-FIX2 partial E: "Show full result" — read the stored (capped, redacted) result
   * for EXACTLY this task through the agent-scoped route and expand its done notice inline.
   * The URL is built solely from opts.agentId + the given taskId: an expansion can never
   * surface another task's result, and another agent's task answers 404 like getMyTask.
   */
  expandTaskResult = async (taskId: string): Promise<void> => {
    if (this.disposed) return;
    this.update((s) => setNoticeResultExpansion(s, taskId, { loading: true, text: null }));
    try {
      const res = await this.fetchImpl(
        `/api/chat/${encodeURIComponent(this.opts.agentId)}/tasks/${encodeURIComponent(taskId)}`,
        { method: 'GET', headers: { Accept: 'application/json' } },
      );
      if (!res.ok) throw new Error(`task result read failed: ${res.status}`);
      const body = (await res.json()) as { result?: string | null };
      if (this.disposed) return;
      this.update((s) => setNoticeResultExpansion(s, taskId, { loading: false, text: body.result ?? null }));
    } catch {
      if (this.disposed) return;
      this.update((s) => setNoticeResultExpansion(s, taskId, { loading: false, text: null, error: true }));
    }
  };

  private setItem(id: string, patch: Partial<Extract<AgentChatItem, { kind: 'user' }>>) {
    this.update((s) => ({
      ...s,
      items: s.items.map((it) => (it.kind === 'user' && it.id === id ? { ...it, ...patch } : it)),
    }));
  }

  /** Resolves once no run stream is open for this client. */
  async whenIdle(): Promise<void> {
    for (;;) {
      if (this.starting) await this.starting.catch(() => {});
      const run = this.active;
      if (!run) return;
      await run.done;
      if (this.active === run) return;
    }
  }

  get isRunOpen(): boolean {
    return this.active !== null;
  }

  // ---- actions ----

  /** Starts a run when idle; sends a follow-up while a run is open.
   * TB-364: every message carries `forwardedProps.tourbillon.clientMessageId` (generated ONCE here,
   * stored on the item, reused by every attempt/retry/backoff/reload — never regenerated); a message
   * sent while an earlier message is failed/retrying is accepted as a WAITING queue entry server-side
   * and NEVER posted as a run (head-of-line, PM Q1). */
  async send(text: string, opts: AgentChatSendOptions = {}): Promise<AgentChatResult> {
    const message = text.trim();
    if (!message) return this.fail({ kind: 'rejected', message: 'Message is empty' });
    if (this.disposed) return this.fail({ kind: 'rejected', message: 'Chat closed' });
    if (this.starting) await this.starting.catch(() => {});
    const extra = messageExtra(opts);
    if (this.active) return this.control('followUp', message, extra);

    const itemId = this.newId();
    // A4/A5: the idempotency key belongs to the MESSAGE: generated once here, read back from the
    // item for every attempt (retry reuses it; a new message gets a different key).
    const clientMessageId = this.newId();
    // A12/A13 (PM Q1): a failed or discarded-pending head blocks this message: it joins the queue
    // as `waiting` via the followUp control (which the endpoint persists and never runs as a turn).
    const blockingHead = this.state.items.find(
      (it) => it.kind === 'user' && (it.delivery === 'failed' || it.delivery === 'retrying'),
    );
    if (blockingHead) {
      // A15: the queue holds at most MAX_QUEUED waiting items (server-persisted ones included —
      // they arrive through history as waiting items); the refusal restores the composer text.
      const waitingCount = this.state.items.filter(
        (it) => it.kind === 'user' && (it.delivery === 'waiting' || it.delivery === 'queued'),
      ).length;
      if (waitingCount >= MAX_QUEUED) {
        return this.fail({
          kind: 'rejected',
          message: `The queue is full (${MAX_QUEUED} waiting messages). Wait for the current reply or Discard the blocked message.`,
        });
      }
      this.update((s) => ({
        ...s,
        items: [
          ...s.items,
          {
            kind: 'user',
            id: itemId,
            text: message,
            mode: 'run',
            delivery: 'waiting',
            at: liveItemAt(),
            clientMessageId,
          },
        ],
      }));
      const result = await this.control('followUp', message, { ...extra, clientMessageId }, undefined, itemId);
      if (!result.ok) this.setItem(itemId, { delivery: 'dropped' });
      else if (result.value?.startedRun === true) this.setItem(itemId, { delivery: 'delivered', mode: 'run' });
      else this.setItem(itemId, { delivery: 'waiting' });
      return result;
    }

    // CHAT-RECONNECT: a user-initiated send takes the thread over; drop any re-attach budget.
    this.attachLosses = 0;
    this.update((s) => ({
      ...s,
      status: 'starting',
      error: null,
      currentRunItemId: itemId,
      items: [
        ...s.items,
        { kind: 'user', id: itemId, text: message, mode: 'run', delivery: 'sending', at: liveItemAt(), clientMessageId },
      ],
    }));
    const start = (async (): Promise<AgentChatResult> => {
      try {
        const { res, ac, runId } = await this.post('run', message, { ...extra, clientMessageId });
        this.openRun(res, ac, runId, [], itemId);
        return { ok: true };
      } catch (err) {
        const error = this.toError(err);
        const failure = classifyAgentError(error);
        // A9/M4 (PM Q2): the failed message stays in the transcript greyed with the banner, it does
        // NOT pop back into the composer — except the parked-widget case, which restores.
        this.setItem(itemId, {
          delivery: 'failed',
          failure: { ...failure, ...(error.pendingWidget ? { toolRan: true } : {}) },
          attempts: 1,
        });
        this.update((s) => ({
          ...s,
          status: 'idle',
          currentRunItemId: null,
          error: { ...error, message: failure.friendly.title },
        }));
        // A21: a transient pre-start failure enters the capped automatic schedule (2 s / 5 s / 12 s).
        this.scheduleAuto(itemId, 1);
        if (error.pendingWidget) this.onParked(error.pendingWidget);
        // A9: parked-widget refusals restore the composer (nothing was stored); everything else
        // lives in the thread only (inThread), the composer must not also get the text back.
        return { ok: false, error: { ...error, inThread: !error.pendingWidget } };
      }
    })();
    this.starting = start;
    try {
      return await start;
    } finally {
      if (this.starting === start) {
        this.starting = null;
        // TB-363 (A3d): a poke that arrived while this send was still starting (e.g. the run
        // was aborted before its stream opened) must not sit pending forever.
        this.drainPendingNotice();
      }
    }
  }

  // ---- TB-364: failed-message retry queue ----

  /**
   * Retries a failed message IN PLACE: same item id, same `clientMessageId` (A5), attempts
   * incremented ONCE per real attempt, server-side persisted (A3/A21, cross-device). Manual Retry
   * always proceeds — the classifier never bars it (A32). Two concurrent Retries on one message
   * share one in-flight promise (A8); a Retry while a run is open is queued and fires once when
   * the run ends (A31). A discarded message can never be retried (A32/A36).
   */
  retry(
    itemId: string,
    opts: { model?: { providerId: string; modelId: string }; auto?: boolean } = {},
  ): Promise<AgentChatResult> {
    if (this.disposed) return Promise.resolve(this.fail({ kind: 'rejected', message: 'Chat closed' }));
    const item = this.state.items.find((it) => it.kind === 'user' && it.id === itemId);
    if (!item || item.kind !== 'user') return Promise.resolve(this.fail({ kind: 'rejected', message: 'No such message' }));
    // A32(e)/A35: only a FAILED (or legacy dropped) message can be retried — never a delivered
    // (already answered) turn, never a discarded one, never a signal/notice item.
    if (item.delivery !== 'failed' && item.delivery !== 'dropped') {
      return Promise.resolve(this.fail({ kind: 'rejected', message: `Message is not failed (${item.delivery})` }));
    }
    const inflight = this.retryInFlight.get(itemId);
    if (inflight) return inflight; // A8: concurrent Retry shares the one attempt
    if (this.active || this.starting) {
      // A31: queue it; drained when the open run ends (exactly one continuation).
      this.setItem(itemId, { delivery: 'waiting', nextRetryAt: undefined });
      this.deferredRetries.set(itemId, opts.model ?? null);
      return Promise.resolve({ ok: true, value: { accepted: true, deferred: true } });
    }
    const key = item.clientMessageId ?? this.newId();
    this.setItem(itemId, { delivery: 'retrying', nextRetryAt: undefined, clientMessageId: key });
    const attempts = item.attempts ?? 1;
    const attempt = (async (): Promise<AgentChatResult> => {
      // A22: a Retry (manual or the automatic timer firing) clears this message's pending timer.
      this.cancelAutoTimer(itemId);
      try {
        if (opts.auto) {
          // S4: one structured telemetry line per automatic attempt — no message text, no key.
          this.opts.backoff?.log?.(
            `tb364 auto-retry attempt ${Math.min(attempts, AUTO_RETRY_CAP)} of ${AUTO_RETRY_CAP} category=${item.failure?.category ?? 'unknown'}`,
          );
        }
        const { res, ac, runId } = await this.post('run', item.text, {
          clientMessageId: key,
          ...(opts.model ? { modelOverride: opts.model } : {}),
        });
        this.openRun(res, ac, runId, [], itemId);
        return { ok: true };
      } catch (err) {
        const error = this.toError(err);
        const failure = classifyAgentError(error);
        this.setItem(itemId, {
          delivery: 'failed',
          failure,
          attempts: attempts + 1,
        });
        this.update((s) => ({ ...s, error: { ...error, message: failure.friendly.title } }));
        // A21/A18: a failed AUTOMATIC attempt schedules the NEXT automatic attempt (cap 3). A failed
        // MANUAL retry stays manual (PM Q3: the user chose; do not surprise them with timers).
        if (opts.auto) this.scheduleAuto(itemId, attempts + 1);
        return { ok: false, error: { ...error, inThread: true } };
      } finally {
        this.retryInFlight.delete(itemId);
      }
    })();
    this.retryInFlight.set(itemId, attempt);
    return attempt;
  }

  /**
   * Discards a failed message (A14/A32/A35/PM Q3): it stays in the thread greyed "Not sent", is
   * never retried, is excluded from the model context (it was never persisted as a turn), and
   * unblocks the messages behind it (A36). Persisted server-side so other devices see it too.
   */
  async discard(itemId: string): Promise<AgentChatResult> {
    if (this.disposed) return this.fail({ kind: 'rejected', message: 'Chat closed' });
    const item = this.state.items.find((it) => it.kind === 'user' && it.id === itemId);
    if (!item || item.kind !== 'user') return this.fail({ kind: 'rejected', message: 'No such message' });
    if (item.delivery !== 'failed' && item.delivery !== 'dropped' && item.delivery !== 'retrying') {
      return this.fail({ kind: 'rejected', message: `Only a failed message can be discarded (${item.delivery})` });
    }
    this.cancelAutoTimer(itemId);
    this.autoScheduled.add(itemId); // A14: a discarded message is never auto-retried, even on reload
    this.autoTimers.delete(itemId);
    // A14: discarding while RETRYING must not leave an orphan run — abort the open attempt first.
    if (item.delivery === 'retrying' && this.active?.ownedItemId === itemId) void this.abort();
    this.setItem(itemId, { delivery: 'discarded', nextRetryAt: undefined });
    this.maybeFlushQueue();
    // Best-effort server-side persist of the discarded marker keyed by clientMessageId (A35
    // cross-device). Local state is authoritative here; a reload re-reads it from the stored marker.
    // A message that failed before start was never stored — the 404 is expected and ignored.
    if (item.clientMessageId) {
      try {
        await this.fetchImpl(
          `/api/assistant/agents/${encodeURIComponent(this.opts.agentId)}/threads/${encodeURIComponent(
            this.opts.threadId,
          )}/messages/discard`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ clientMessageId: item.clientMessageId }),
          },
        );
      } catch {
        /* local state stands; the stored marker converges on the next reload */
      }
    }
    return { ok: true, value: { accepted: true } };
  }

  /** A14 (test seam): whether a message would be auto-retried (never once discarded). */
  queueRetryable(itemId: string): boolean {
    const item = this.state.items.find((it) => it.kind === 'user' && it.id === itemId);
    if (!item || item.kind !== 'user') return false;
    if (item.delivery !== 'failed' || !item.failure) return false;
    return this.autoRetryEligible(item, item.attempts ?? 1);
  }

  /** A11 (test seam): a follow-up must never be `dropped` by a FAILED run — only by a user stop. */
  followUpDroppedByFailedRun(): boolean {
    return (
      this.state.lastOutcome === 'error' &&
      this.state.items.some((it) => it.kind === 'user' && it.delivery === 'dropped')
    );
  }

  /** When the failed head resolves (Retry success or Discard), the first waiting message goes next. */
  private maybeFlushQueue(): void {
    if (this.active || this.starting || this.disposed) return;
    const blocked = this.state.items.some((it) => it.kind === 'user' && (it.delivery === 'failed' || it.delivery === 'retrying'));
    if (blocked) return;
    const next = this.state.items.find((it) => it.kind === 'user' && it.delivery === 'waiting');
    if (!next || next.kind !== 'user') return;
    void this.retry(next.id);
  }

  /** Drain deferred Retries one at a time (A31: exactly one continuation when the run ends). */
  private drainDeferredRetries(): void {
    if (this.disposed || this.active || this.starting) return;
    const first = this.deferredRetries.entries().next();
    if (first.done) return;
    const [itemId, model] = first.value;
    this.deferredRetries.delete(itemId);
    void this.retry(itemId, model ? { model } : {});
  }

  /**
   * A21 (PM Q3): schedule the next automatic attempt for a failed message — ONLY for transient
   * classes (429/5xx/network/timeout), only for the head of the queue (A12/A22), only below the
   * cap, never after side effects (partial/tool, PM Q7), never for discarded. A `Retry-After`
   * raises the delay but is never shortened; above 60 s nothing is scheduled (the copy states it).
   * `usedAttempts` counts attempts already made (1 after the original send).
   */
  private scheduleAuto(itemId: string, usedAttempts: number): void {
    if (this.disposed) return;
    if (!this.autoRetryEligibleById(itemId, usedAttempts)) return;
    if (this.autoScheduled.has(itemId) || this.autoTimers.has(itemId)) return;
    const item = this.state.items.find((it) => it.kind === 'user' && it.id === itemId);
    if (!item || item.kind !== 'user' || !item.failure) return;
    const delays = this.opts.backoff?.delaysMs ?? DEFAULT_BACKOFF_DELAYS_MS;
    const base = delays[Math.min(usedAttempts, delays.length) - 1] ?? delays[delays.length - 1] ?? 2000;
    let delay = base;
    const ra = item.failure.retryAfterMs;
    if (typeof ra === 'number' && ra > 0) {
      if (ra > MAX_AUTO_RETRY_AFTER_MS) {
        // A21/A23: state the wait in the copy instead of scheduling it.
        this.setItem(itemId, { nextRetryAt: undefined });
        return;
      }
      delay = Math.max(delay, ra); // A22: never shortened below Retry-After
    }
    // S1: additive jitter ≤ 20 %, injectable and deterministic under `random`.
    const rand = this.opts.backoff?.random ?? Math.random;
    delay = Math.round(delay * (1 + Math.min(1, Math.max(0, rand())) * DEFAULT_JITTER_FRACTION));
    this.autoScheduled.add(itemId);
    this.setItem(itemId, { nextRetryAt: Date.now() + delay });
    const schedule =
      this.opts.backoff?.schedule ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        (t as unknown as { unref?: () => void }).unref?.();
        return () => clearTimeout(t);
      });
    this.autoTimers.set(
      itemId,
      schedule(() => {
        this.autoTimers.delete(itemId);
        if (this.disposed) return;
        // S2: a hidden tab never starts an attempt storm — defer while hidden, retry the check later.
        if (typeof document !== 'undefined' && document.hidden) {
          this.autoScheduled.delete(itemId);
          this.scheduleAuto(itemId, usedAttempts);
          return;
        }
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          // S2: offline pauses attempts; the next 'online' event (or user Retry) resumes.
          this.autoScheduled.delete(itemId);
          return;
        }
        void this.retry(itemId, { auto: true });
      }, delay),
    );
  }

  private cancelAutoTimer(itemId: string): void {
    const cancel = this.autoTimers.get(itemId);
    if (cancel) cancel();
    this.autoTimers.delete(itemId);
    this.autoScheduled.delete(itemId);
    this.setItem(itemId, { nextRetryAt: undefined });
  }

  autoRetryEligibleById(itemId: string, usedAttempts: number): boolean {
    const item = this.state.items.find((it) => it.kind === 'user' && it.id === itemId);
    if (!item || item.kind !== 'user') return false;
    return this.autoRetryEligible(item, usedAttempts);
  }

  private autoRetryEligible(item: Extract<AgentChatItem, { kind: 'user' }>, usedAttempts: number): boolean {
    if (item.delivery !== 'failed' || !item.failure) return false;
    if (!item.failure.retryable) return false; // A18/A37: permanent classes never enter the schedule
    if (item.failure.partial || item.failure.toolRan) return false; // A20 (PM Q7): side effects bar auto
    if (usedAttempts > AUTO_RETRY_CAP) return false; // A21/A23: cap 3 automatic attempts
    if (this.state.items.some((it) => it.kind === 'user' && (it.delivery === 'failed' || it.delivery === 'retrying') && it.id !== item.id)) {
      return false; // A12/A22 (M27): only the head failed message is auto-retried
    }
    return true;
  }

  /** Redirects the open run with a new instruction; starts a run when idle. */
  async steer(text: string, opts: AgentChatSendOptions = {}): Promise<AgentChatResult> {
    const message = text.trim();
    if (!message) return this.fail({ kind: 'rejected', message: 'Message is empty' });
    if (this.starting) await this.starting.catch(() => {});
    if (!this.active) return this.send(message, opts);
    return this.control('steer', message, messageExtra(opts));
  }

  /** Stops the open run, or (no run stream open) a run parked on a card. */
  async abort(): Promise<AgentChatResult> {
    if (this.starting) await this.starting.catch(() => {});
    const run = this.active;
    if (!run) {
      if (this.state.parked || this.state.pendingTools.some((p) => p.reason === 'tool_suspended')) {
        return this.stopParkedRun();
      }
      return { ok: true, value: { accepted: false } };
    }
    this.update((s) => ({ ...s, status: 'stopping' }));
    const result = await this.control('abort');
    if (this.active !== run) return result; // ended meanwhile
    if (result.ok && result.value?.accepted === true) {
      const dropped = result.value.droppedFollowUps;
      if (typeof dropped === 'number') this.update((s) => markDroppedFollowUps(s, dropped));
      const timeout = this.opts.abortTimeoutMs ?? 10_000;
      const timer = setTimeout(() => {
        if (this.active === run) this.closeRun(run, 'abort');
      }, timeout);
      void run.done.finally(() => clearTimeout(timer));
      return result;
    }
    // Refused or failed: stop listening here. (STREAM-1: closing the stream does not stop the run on
    // the endpoint; a refused abort means there was no run to stop.)
    this.closeRun(run, 'abort');
    return result.ok ? { ok: true, value: { ...result.value, closedStream: true } } : result;
  }

  /** Approves or declines a pending tool call. */
  async respondToTool(toolCallId: string, approved: boolean): Promise<AgentChatResult> {
    const result = await this.control('toolApproval', undefined, { toolCallId, approved });
    if (!result.ok) return result;
    const r = (result.value?.results as Array<{ toolCallId: string; accepted: boolean; reason?: string }>) ?? [];
    const mine = r.find((x) => x.toolCallId === toolCallId);
    if (result.value?.accepted === true && mine?.accepted !== false) {
      // With no run stream open here (the run ended with an interrupt), nothing will report the
      // tool's progress or result to this client: say so instead of showing it as running.
      const detached = approved && !this.active;
      this.update((s) => ({
        ...s,
        pendingTools: s.pendingTools.filter((p) => p.toolCallId !== toolCallId),
        items: s.items.map((it) =>
          it.kind === 'tool' && it.id === toolCallId
            ? { ...it, status: !approved ? 'denied' : detached ? 'detached' : 'running' }
            : it,
        ),
        ...(detached ? { error: { kind: 'detached', message: TOOL_DETACHED_MESSAGE } } : {}),
      }));
      return result;
    }
    const error: AgentChatError = {
      kind: 'rejected',
      message: `Tool decision not applied (${mine?.reason ?? 'not_pending'})`,
    };
    this.update((s) => ({ ...s, error }));
    return { ok: false, error };
  }

  /** WID-3: answers a suspended widget call; the endpoint validates it and resumes the run. */
  answerWidget(toolCallId: string, answer: unknown): Promise<AgentChatResult> {
    return this.resumeWidget({ interruptId: toolCallId, status: 'resolved', payload: { answer } });
  }

  /** WID-3: dismisses a suspended widget call; the run resumes with a dismissed result. */
  dismissWidget(toolCallId: string): Promise<AgentChatResult> {
    return this.resumeWidget({ interruptId: toolCallId, status: 'cancelled' });
  }

  private async resumeWidget(entry: AguiResumeInput): Promise<AgentChatResult> {
    const id = entry.interruptId;
    if (this.disposed) return this.fail({ kind: 'rejected', message: 'Chat closed' });
    if (this.starting) await this.starting.catch(() => {});
    this.update((s) => setWidgetSend({ ...s, error: null }, id, 'sending'));
    // No `action`: a `resume` entry is the decision (the endpoint reads it as toolApproval).
    const result = await this.control('toolApproval', undefined, undefined, [entry]);
    if (!result.ok) {
      this.update((s) => setWidgetSend(s, id, 'failed'));
      return result;
    }
    if (result.value?.startedRun === true) {
      this.update((s) => ({
        ...setWidgetSend(s, id, 'sent'),
        pendingTools: s.pendingTools.filter((p) => p.toolCallId !== id),
      }));
      return result;
    }
    // Answered with a control result: nothing was resumed (e.g. already answered elsewhere).
    const error: AgentChatError = { kind: 'rejected', message: WIDGET_NOT_PENDING_MESSAGE };
    this.update((s) => ({ ...setWidgetSend(s, id, 'failed'), error }));
    return { ok: false, error };
  }

  /**
   * Opens the chat on its thread: loads the thread's messages (fresh), then re-attaches to this
   * session's run if one is still open on the thread (STREAM-1), else shows again the cards still
   * waiting on it (WID-3; after the history, so a waiting card is the stored call, not a duplicate).
   * Resolves once the history is shown.
   */
  async open(): Promise<AgentChatResult> {
    const history = await this.loadHistory();
    if (!this.disposed) {
      void this.attachOpenRun().then((attached) => {
        if (!attached && !this.disposed) {
          // TB-364 (A10/A23): a stored `retrying` item whose run cannot be re-attached settles to
          // failed-manual (attempts preserved); no automatic attempt fires on open (PM Q3).
          void this.settleAfterResumeIfStale();
          void this.restorePending();
        }
      });
    }
    return history;
  }

  /** TB-364: after a load with no attachable run, a stale `retrying`/`queued` item is settled. */
  private async settleAfterResumeIfStale(): Promise<void> {
    if (this.active || this.starting) return;
    this.update((s) => settleAfterResume(s));
    // A12/A28: waiting items behind a RESOLVED head run one at a time, in send order.
    this.maybeFlushQueue();
  }

  /**
   * STREAM-1: the page is shown again (or back online) after its run stream may have been lost (iPad
   * Safari suspends a backgrounded tab's fetch). Closes the local run stream if one is open (it may be
   * dead without having errored; the endpoint keeps the run going, so this only detaches), reloads the
   * thread's messages and merges them into what is shown, then re-attaches to the run if it is still
   * open; if not, what was left running here is settled. `state.reconnecting` is set meanwhile.
   * Concurrent calls share one resume.
   */
  resume(): Promise<AgentChatResult> {
    if (this.disposed) return Promise.resolve(this.fail({ kind: 'rejected', message: 'Chat closed' }));
    // CHAT-RECONNECT: a page-level resume starts a fresh re-attach budget (an auto-retry does not).
    this.attachLosses = 0;
    return this.startResume();
  }

  private startResume(): Promise<AgentChatResult> {
    if (this.resuming) return this.resuming;
    const resuming = this.doResume().finally(() => {
      if (this.resuming === resuming) this.resuming = null;
    });
    this.resuming = resuming;
    return resuming;
  }

  private async doResume(): Promise<AgentChatResult> {
    if (this.starting) await this.starting.catch(() => {});
    const run = this.active;
    if (run) {
      run.closedLocally = 'superseded';
      this.active = null;
      run.ac.abort();
    }
    this.update((s) => ({ ...s, reconnecting: true }));
    try {
      const history = await this.loadHistory('merge');
      if (this.disposed) return history;
      const attached = await this.attachOpenRun();
      // (A run this client started meanwhile is its own; leave it.)
      if (!attached && !this.disposed && !this.active && !this.starting) {
        // The run ended while the stream was lost: its last messages may have been stored just now.
        if (run || this.state.status !== 'idle') await this.loadHistory('merge');
        // CHAT-RECONNECT: show again the cards still waiting before resolving, so a chat that lost
        // its stream while a question was parked is answerable again once resume() returns.
        await this.restorePending();
        if (!this.active && !this.starting) this.update(settleAfterResume);
      }
      return history.ok ? { ok: true, value: { attached } } : history;
    } finally {
      // CHAT-RECONNECT: the adopted stream can die just before this finally (its finishRun already
      // set the flag and scheduled the retry): keep the chrome while a re-attach timer is pending —
      // that timer's resume clears it, the active-run branch clears it, or the spent budget below
      // reports the lost connection (and must clear it, so the banner is not hidden forever).
      this.update((s) => (s.reconnecting && this.reconnectTimer === undefined ? { ...s, reconnecting: false } : s));
    }
  }

  /**
   * STREAM-1: re-subscribes to this session's run on the thread if one is open (action `attach`); the
   * response replays the run from RUN_STARTED and is adopted as the open run. True when attached.
   */
  private async attachOpenRun(): Promise<boolean> {
    if (this.disposed || this.active || this.starting) return false;
    try {
      const { res, ac, runId } = await this.post('attach');
      const decision = await this.readDecision(res, ac, runId, true);
      return decision.mode === 'run';
    } catch {
      return false;
    }
  }

  /**
   * P0 (agent switch): fetches the thread's persisted messages (never from a cache) and shows them
   * before anything this client streamed itself. Each chat that opens (agent switch, reload) calls
   * this, so the transcript includes turns the agent wrote while the user was elsewhere.
   * CHAT-PAGE-1: only the newest page; older pages come from `loadPrevious()`.
   * A failure is shown as the chat error; the chat still works.
   * `merge` (STREAM-1 resume): the newest page is merged into what is shown (`mergeHistoryPage`:
   * older pages already shown stay in front) instead of put before it.
   */
  async loadHistory(mode: 'seed' | 'merge' = 'seed'): Promise<AgentChatResult> {
    return this.loadPage(null, mode);
  }

  /**
   * CHAT-PAGE-1: "Load previous": fetches the page before the oldest stored message shown and prepends
   * it. No-op (ok) when there is nothing older or a load is already in flight.
   */
  async loadPrevious(): Promise<AgentChatResult> {
    const { hasMore, cursor, loading } = this.state.history;
    if (this.disposed) return this.fail({ kind: 'rejected', message: 'Chat closed' });
    if (!hasMore || !cursor || loading) return { ok: true };
    return this.loadPage(cursor);
  }

  private async loadPage(before: string | null, mode: 'seed' | 'merge' = 'seed'): Promise<AgentChatResult> {
    if (this.disposed) return this.fail({ kind: 'rejected', message: 'Chat closed' });
    if (before) this.update((s) => ({ ...s, history: { ...s.history, loading: true } }));
    let page: Awaited<ReturnType<typeof fetchThreadHistoryPage>>;
    try {
      page = await fetchThreadHistoryPage({
        agentId: this.opts.agentId,
        threadId: this.opts.threadId,
        limit: this.opts.historyPageSize ?? ASSISTANT_TRANSCRIPT_PAGE_SIZE,
        before,
        fetch: this.fetchImpl,
      });
    } catch (err) {
      const status = (err as { status?: unknown })?.status;
      const error: AgentChatError = {
        kind: typeof status === 'number' ? 'http' : 'network',
        message: `Could not load earlier messages: ${err instanceof Error ? err.message : String(err)}`,
        ...(typeof status === 'number' ? { status } : {}),
      };
      this.update((s) => ({ ...s, error, history: { ...s.history, loading: false } }));
      return { ok: false, error };
    }
    const items = chatItemsFromStoredMessages(page.messages);
    if (mode === 'merge') {
      const pager = { hasMore: page.hasMore, cursor: page.messages[0]?.id ?? null };
      this.update((s) => mergeHistoryPage(s, items, pager));
      return { ok: true };
    }
    this.update((s) => ({
      ...seedHistory(s, items),
      history: {
        hasMore: page.hasMore,
        // An empty page keeps the cursor it was asked with (nothing older was found).
        cursor: page.messages[0]?.id ?? before,
        loading: false,
      },
    }));
    return { ok: true };
  }

  /**
   * WID-3: asks the endpoint which cards are still waiting on this thread (e.g. after a reload) and
   * shows them again, answerable; also records the card the session's run is parked on, if any.
   * Failures are not shown (the chat works as before without them).
   */
  async restorePending(): Promise<AgentChatResult> {
    if (this.disposed) return this.fail({ kind: 'rejected', message: 'Chat closed' });
    let decision: Decision;
    try {
      const { res, ac, runId } = await this.post('pending');
      decision = await this.readDecision(res, ac, runId);
    } catch (err) {
      return { ok: false, error: this.toError(err) };
    }
    if (decision.mode !== 'control') return this.fail({ kind: 'rejected', message: 'No pending cards answer' });
    const value = decision.value;
    // A run opened meanwhile has its own state; do not overwrite it.
    if (!this.active) this.update((s) => restorePendingWidgets(s, value, this.opts.threadId));
    return { ok: true, value };
  }

  /** WID-3: a send was refused because the session's run is parked on a card. */
  private onParked(parked: NonNullable<AgentChatState['parked']>) {
    this.update((s) => setParked(s, parked));
    // A card on this thread that is not shown (e.g. after a reload): fetch and show it.
    const shown = this.state.items.some((it) => it.kind === 'tool' && it.id === parked.toolCallId && it.status === 'suspended');
    if (!parked.elsewhere && !shown) void this.restorePending();
  }

  /** WID-3: stops a run parked on a card (no run stream is open here): action `abort` on its thread. */
  private async stopParkedRun(): Promise<AgentChatResult> {
    const threadId = this.state.parked?.threadId ?? this.opts.threadId;
    let decision: Decision;
    try {
      const { res, ac, runId } = await this.post('abort', undefined, undefined, undefined, threadId);
      decision = await this.readDecision(res, ac, runId);
    } catch (err) {
      const error = this.toError(err);
      this.update((s) => ({ ...s, error }));
      return { ok: false, error };
    }
    if (decision.mode !== 'control') {
      const error: AgentChatError = { kind: 'network', message: 'No answer from the agent' };
      this.update((s) => ({ ...s, error }));
      return { ok: false, error };
    }
    // Accepted (stopped) or not running any more: either way nothing is parked now.
    this.update((s) => ({ ...releaseParkedWidgets(s), error: null }));
    return { ok: true, value: decision.value };
  }

  /** Clears the last error (e.g. after the user dismisses it). */
  clearError(): void {
    this.update((s) => (s.error ? { ...s, error: null } : s));
  }

  /**
   * Closes the client. An open run stream is closed; STREAM-1: the run itself goes on at the endpoint
   * (a chat opened again re-attaches to it). Use `abort()` to stop it.
   */
  dispose(): void {
    if (this.disposed) return;
    const run = this.active;
    if (run) {
      run.closedLocally = 'dispose';
      run.ac.abort();
    }
    this.active = null;
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = undefined;
    if (this.noticeTimer) clearInterval(this.noticeTimer);
    this.noticeTimer = undefined;
    // TB-364 (A22/M26): every backoff timer dies with the client — no request may fire after this.
    for (const cancel of this.autoTimers.values()) {
      try {
        cancel();
      } catch {
        /* a cancel must never break dispose */
      }
    }
    this.autoTimers.clear();
    this.autoScheduled.clear();
    this.retryInFlight.clear();
    this.deferredRetries.clear();
    if (this.visibilityHandler && typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.visibilityHandler);
      this.visibilityHandler = undefined;
    }
    this.pendingNotice = false;
    this.disposed = true;
    this.listeners.clear();
  }

  // ---- internals ----

  private fail(error: AgentChatError): AgentChatResult {
    return { ok: false, error };
  }

  private toError(err: unknown): AgentChatError {
    if (err instanceof RequestFailed) return err.error;
    return { kind: 'network', message: err instanceof Error ? err.message : String(err) };
  }

  /** RunAgentInput for one request (the endpoint reads the last user message only). */
  buildInput(
    action: AguiAction,
    message?: string,
    extra: Record<string, unknown> = {},
    resume?: AguiResumeInput[],
    /** Another thread of the same agent (WID-3: stopping a run parked on a card there). */
    threadId: string = this.opts.threadId,
  ) {
    const { resourceId, sessionScope, context } = this.opts;
    const runId = this.newId();
    return {
      threadId,
      runId,
      state: {},
      messages: message !== undefined ? [{ id: this.newId(), role: 'user' as const, content: message }] : [],
      tools: this.opts.tools ?? [],
      context: [],
      ...(resume ? { resume } : {}),
      forwardedProps: {
        tourbillon: {
          // With `resume` entries the action is implied (and an explicit toolApproval would add a decision).
          ...(resume ? {} : { action }),
          ...(resourceId ? { resourceId } : {}),
          ...(sessionScope ? { sessionScope } : {}),
          ...(context ? { context } : {}),
          ...extra,
        },
      },
    };
  }

  private async post(
    action: AguiAction,
    message?: string,
    extra?: Record<string, unknown>,
    resume?: AguiResumeInput[],
    threadId?: string,
  ) {
    const endpoint = this.opts.endpoint ?? `/api/agui/${encodeURIComponent(this.opts.agentId)}`;
    const attempts = action === 'run' ? 0 : (this.opts.retry?.attempts ?? 3);
    const delayMs = this.opts.retry?.delayMs ?? 300;
    for (let attempt = 0; ; attempt++) {
      const input = this.buildInput(action, message, extra, resume, threadId);
      const ac = new AbortController();
      let res: Response;
      try {
        res = await this.fetchImpl(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
          body: JSON.stringify(input),
          signal: ac.signal,
        });
      } catch (err) {
        throw new RequestFailed({ kind: 'network', message: err instanceof Error ? err.message : String(err) });
      }
      if (res.ok && res.body) return { res, ac, runId: input.runId };
      if (res.ok) throw new RequestFailed({ kind: 'network', message: 'Empty response from the agent' });
      const { message: msg, body } = await errorBody(res);
      if (res.status === 409 && RETRY_SHORTLY.test(msg) && attempt < attempts && !this.disposed) {
        await sleep(delayMs * (attempt + 1));
        continue;
      }
      const pendingWidget = res.status === 409 ? parkedWidgetFromBody(body, this.opts.threadId) : null;
      throw new RequestFailed({
        kind: res.status === 409 ? 'conflict' : 'http',
        message: msg,
        status: res.status,
        ...(pendingWidget ? { pendingWidget } : {}),
      });
    }
  }

  /** Sends a control action; a response that turns out to be a run is adopted as the open run.
   * TB-364: when `existingItemId` is given the message item was already added by the caller
   * (send-with-blocked-head) and keeps its id and clientMessageId through this control request. */
  private async control(
    action: Exclude<AguiAction, 'run'>,
    message?: string,
    extra?: Record<string, unknown>,
    resume?: AguiResumeInput[],
    existingItemId?: string,
  ): Promise<AgentChatResult> {
    const itemId = existingItemId ?? (message !== undefined ? this.newId() : null);
    if (itemId && message !== undefined && !existingItemId) {
      const mode = action === 'steer' ? 'steer' : 'followUp';
      this.update((s) => ({
        ...s,
        items: [...s.items, { kind: 'user', id: itemId, text: message, mode, delivery: 'sending', at: liveItemAt() }],
      }));
    }
    let decision: Decision;
    try {
      const { res, ac, runId } = await this.post(action, message, extra, resume);
      decision = await this.readDecision(res, ac, runId);
    } catch (err) {
      const error = this.toError(err);
      // TB-370-FIX1 (audit F13, A40, mutant M67): A24 — the banner carries friendly, fixed
      // copy only. Classify the raw toError() message and put ONLY the friendly title on
      // state.error (the banner renders state.error.message verbatim); raw provider /
      // stack text with credentials must never reach it. Same pattern as the send() /
      // retry() catches.
      const failure = classifyAgentError(error);
      const bannerError: AgentChatError = { ...error, message: failure.friendly.title };
      if (itemId) this.setItem(itemId, { delivery: 'failed' });
      if (action === 'abort' && this.state.status === 'stopping' && this.active) {
        this.update((s) => ({ ...s, status: 'running' }));
      }
      this.update((s) => ({ ...s, error: bannerError }));
      return { ok: false, error: bannerError };
    }
    if (decision.mode === 'run') {
      if (itemId) this.setItem(itemId, { delivery: 'delivered', mode: 'run' });
      return { ok: true, value: { accepted: true, startedRun: true } };
    }
    if (decision.mode === 'empty') {
      const error: AgentChatError = { kind: 'network', message: 'No answer from the agent' };
      if (itemId) this.setItem(itemId, { delivery: 'failed' });
      this.update((s) => ({ ...s, error }));
      return { ok: false, error };
    }
    const value = decision.value;
    if (itemId) {
      const accepted = value.accepted === true;
      // TB-364 (A13): the endpoint kept this message as a waiting queue entry (head-of-line).
      if (accepted && value.waiting === true) {
        this.setItem(itemId, { delivery: 'waiting' });
        return { ok: true, value };
      }
      const delivery = !accepted ? 'failed' : action === 'steer' ? 'delivered' : 'queued';
      // Already over (the open run ended before this answer arrived): a queued follow-up was dropped
      // by the endpoint and reported on that run; nothing else will report it.
      // TB-364 (A11): when THIS client saw the run end in error, the follow-ups wait, they are not
      // dropped — endRun already marked them; do not re-mark here after that outcome.
      const droppedNow =
        delivery === 'queued' &&
        existingItemId === undefined &&
        !this.active &&
        this.state.lastOutcome !== 'error' &&
        this.state.lastOutcome !== 'disconnected';
      this.setItem(itemId, { delivery: droppedNow ? 'dropped' : delivery });
    }
    return { ok: true, value };
  }

  /**
   * Reads the first events of a response: a control stream (RUN_STARTED, tourbillon.control,
   * RUN_FINISHED) resolves with its value; anything else is a run and is adopted.
   */
  private readDecision(res: Response, ac: AbortController, runId: string, fromAttach = false): Promise<Decision> {
    return new Promise<Decision>((resolve, reject) => {
      const held: AguiClientEvent[] = [];
      let decided: Decision | null = null;
      let adopted: ((e: AguiClientEvent) => void) | null = null;
      const body = res.body!;
      const reading = readAguiEvents(body, (ev) => {
        if (adopted) return adopted(ev);
        if (decided) return; // rest of a control stream
        if (ev.type === 'RUN_STARTED' && held.length === 0) {
          held.push(ev);
          return;
        }
        if (ev.type === 'CUSTOM' && ev.name === AGUI_CLIENT_CUSTOM.control) {
          decided = { mode: 'control', value: (ev.value ?? {}) as Record<string, unknown> };
          resolve(decided);
          return;
        }
        decided = { mode: 'run' };
        adopted = this.adoptRun(ac, runId, reading, [...held, ev], fromAttach);
        resolve(decided);
      });
      reading.then(
        () => {
          if (!decided) resolve({ mode: 'empty' });
        },
        (err) => {
          if (!decided) reject(new RequestFailed({ kind: 'network', message: String(err?.message ?? err) }));
        },
      );
    });
  }

  /** Run response for action `run`: read it as the open run. */
  private openRun(res: Response, ac: AbortController, runId: string, held: AguiClientEvent[], ownedItemId?: string) {
    let push: ((e: AguiClientEvent) => void) | null = null;
    const pending: AguiClientEvent[] = [];
    const reading = readAguiEvents(res.body!, (ev) => (push ? push(ev) : pending.push(ev)));
    push = this.adoptRun(ac, runId, reading, [...held, ...pending], false, ownedItemId);
  }

  /** Makes a response stream the open run; returns the per-event handler for the rest of it. */
  private adoptRun(
    ac: AbortController,
    runId: string,
    reading: Promise<void>,
    first: AguiClientEvent[],
    attached = false,
    ownedItemId?: string,
  ): (e: AguiClientEvent) => void {
    const previous = this.active;
    if (previous) {
      // A new run was accepted (or re-attached), so the endpoint no longer holds the old one: stop
      // reading it without closing it here.
      previous.closedLocally = 'superseded';
    }
    const token = ++this.tokens;
    let terminal = false;
    const run: OpenRun = {
      token,
      ac,
      runId,
      done: Promise.resolve(),
      ...(attached ? { attached: true } : {}),
      ...(ownedItemId ? { ownedItemId } : {}),
    };
    this.active = run;
    // TB-364 (A1/A29): the reducer marks THIS run's item on RUN_ERROR — never "the last stored
    // user row", which a notice row can follow.
    this.update((s) => ({ ...s, currentRunItemId: ownedItemId ?? null }));
    const onEvent = (ev: AguiClientEvent) => {
      if (this.active !== run || terminal || run.closedLocally) return;
      if (ev.type === 'RUN_FINISHED' || ev.type === 'RUN_ERROR') {
        terminal = true;
        this.attachLosses = 0; // the run reached its end over this stream: the budget is whole again
      }
      this.update((s) => applyRunEvent(s, ev));
      try {
        this.opts.onRunEvent?.(ev);
      } catch {
        /* a listener must not break the stream */
      }
      if (terminal) {
        this.active = null;
        if (run.ownedItemId) {
          if (ev.type === 'RUN_ERROR') {
            // A21: the failed attempt enters the capped automatic schedule (when eligible).
            const owned = this.state.items.find((it) => it.kind === 'user' && it.id === run.ownedItemId);
            this.scheduleAuto(run.ownedItemId, owned?.kind === 'user' ? owned.attempts ?? 1 : 1);
          } else if (ev.type === 'RUN_FINISHED' && (ev as { outcome?: { type?: string } }).outcome?.type !== 'cancelled') {
            // A3: the failed marker is cleared on a successful attempt; future failures re-schedule.
            this.autoScheduled.delete(run.ownedItemId);
            this.autoTimers.delete(run.ownedItemId);
          }
        }
        // TB-363 (A3): the run settled — deliver any notice that arrived mid-turn.
        this.drainPendingNotice();
        // TB-364 (A31): deferred Retries continue now; (A12c) the waiting queue flushes in order.
        this.drainDeferredRetries();
        this.maybeFlushQueue();
      }
    };
    run.done = reading.then(
      () => this.finishRun(run, terminal),
      () => this.finishRun(run, terminal),
    );
    for (const ev of first) onEvent(ev);
    return onEvent;
  }

  private finishRun(run: OpenRun, sawTerminal: boolean) {
    if (sawTerminal || run.closedLocally) return; // ended normally, closed here, or superseded
    if (this.active === run) this.active = null;
    if (this.active !== null) return; // superseded by a newer run
    // CHAT-RECONNECT: a stream adopted by `attach` died without ending (the reconnect itself dropped,
    // e.g. iPad Safari's network wake-up): re-attach on a bounded schedule instead of reporting a lost
    // connection. The disconnect below is shown only once that budget is spent.
    if (run.attached) {
      const budget = this.opts.reconnect ?? DEFAULT_RECONNECT;
      if (this.attachLosses < budget.attempts) {
        this.attachLosses += 1;
        this.update((s) => (s.reconnecting ? s : { ...s, reconnecting: true }));
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = undefined;
          if (this.disposed) return;
          if (this.active || this.starting) {
            // A run started here meanwhile (e.g. the user sent a message): nothing to re-attach to.
            this.update((s) => (s.reconnecting ? { ...s, reconnecting: false } : s));
            return;
          }
          void this.startResume();
        }, Math.max(0, budget.delayMs) * this.attachLosses);
        return;
      }
    }
    this.attachLosses = 0;
    this.update((s) => ({
      ...endRun(s, 'disconnected', { kind: 'disconnected', message: 'The connection to the agent was lost' }),
      // CHAT-RECONNECT: the budget is spent — the flag must not survive here, the banner is hidden
      // while reconnecting, so a left-over flag would swallow the lost-connection report.
      reconnecting: false,
    }));
    // TB-364 (A17/A21): a lost stream on a run this client started is a network-class failure of
    // its message — marked failed in place (attempt counted, partial/tool facts from the items)
    // and enters the capped automatic schedule.
    if (run.ownedItemId) {
      const itemId = run.ownedItemId;
      this.update((s) =>
        markRunItemFailed(s, itemId, classifyAgentError({ kind: 'disconnected', message: 'The connection to the agent was lost' })),
      );
      const attempts = (this.state.items.find((it) => it.kind === 'user' && it.id === itemId) as { attempts?: number } | undefined)?.attempts ?? 1;
      this.scheduleAuto(itemId, attempts);
    }
    // TB-363 (A3d): the run is over by any path — deferred notices still land.
    this.drainPendingNotice();
    // TB-364 (A31/A12c): deferred Retries and the waiting queue continue over any settle path.
    this.drainDeferredRetries();
    this.maybeFlushQueue();
  }

  /** Stops listening to the open run stream from this side (STREAM-1: the endpoint run goes on). */
  private closeRun(run: OpenRun, why: 'abort') {
    if (run.closedLocally) return;
    run.closedLocally = why;
    if (this.active === run) this.active = null;
    run.ac.abort();
    this.update((s) => endRun(s, 'cancelled'));
    // TB-363 (A3d): an aborted turn must not swallow a notice that arrived during it.
    this.drainPendingNotice();
  }

  // ─── TB-363 (R2 / A1 / A3): open-page task-progress notice delivery ─────────────────────
  //
  // The server-side bridge queues the notice as a persisted signal row on the ORIGIN thread
  // (Mastra serializes it behind this session's run when busy) and then pokes
  // `chat_task_notice` on sse:{companyId}. The browser layer calls `handleTaskNotice` with
  // that poke; the notice itself always arrives THROUGH THE STORE (loadHistory merge, keyed
  // upsert by stored message id) — never as a client-invented item — so reload, reconnect and
  // live poke all collapse to exactly one item per signal row (A4.3), and mid-stream delivery
  // is structurally impossible: while this client's run is open the poke only sets a flag,
  // consumed when the run ends (success, error or abort).

  /**
   * A `chat_task_notice` poke for this chat's thread (from the page's EventSource on
   * /api/sse/[companyId]). Idempotent; safe to call repeatedly. While a run is open the merge
   * is deferred to the run's end (never mid-turn); when idle it merges the thread's stored
   * messages now, retrying briefly because the signal row is persisted asynchronously right
   * after the poke.
   */
  handleTaskNotice(target: {
    threadId?: string;
    agentId?: string;
    taskId?: string;
    runId?: string;
    resultWake?: boolean;
  }): void {
    if (this.disposed) return;
    if (target.threadId && target.threadId !== this.opts.threadId) return;
    // PTTP-4 (TB-384 MUST-O): a transient done-with-result stores NO row — the merge can
    // never surface it, so the poke itself is the producer: the chat-state reducer appends
    // the single ephemeral resultWake item (idempotent by taskId+runId), rendered only as
    // the busy row and cleared by reply / error / the 45s timeout (task-result-busy).
    if (target.resultWake === true) {
      this.update((s) => appendTaskResultWake(s, { taskId: target.taskId, runId: target.runId }));
    }
    if (this.active || this.starting) {
      this.pendingNotice = true;
      return;
    }
    void this.mergeNoticesWithRetry();
  }

  /** Called when a run ends (finished / errored / aborted / lost): deliver deferred notices. */
  private drainPendingNotice(): void {
    if (!this.pendingNotice) return;
    this.pendingNotice = false;
    if (this.disposed || this.active || this.starting) return;
    void this.mergeNoticesWithRetry();
  }

  /** Bounded, injectable retry merge of the stored transcript (the notice row lands just after the poke). */
  private async mergeNoticesWithRetry(): Promise<void> {
    if (this.noticeMerging || this.disposed) return;
    this.noticeMerging = true;
    try {
      const plan = this.opts.noticeRefresh ?? DEFAULT_NOTICE_REFRESH;
      const attempts = Math.max(1, plan.attempts);
      for (let i = 0; i < attempts; i++) {
        if (this.disposed || this.active || this.starting) return;
        await this.loadHistory('merge');
        if (this.disposed) return;
        const delay = plan.delaysMs?.[i] ?? plan.delayMs ?? 0;
        if (i < attempts - 1 && delay > 0) await sleep(delay);
      }
    } finally {
      this.noticeMerging = false;
      // A poke that arrived during the merge: one more pass keeps "never lost" honest.
      if (this.pendingNotice && !this.disposed) {
        this.pendingNotice = false;
        void this.mergeNoticesWithRetry();
      }
    }
  }
}

export function createAgentChatClient(opts: AgentChatClientOptions): AgentChatClient {
  return new AgentChatClient(opts);
}
