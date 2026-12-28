'use client';

/**
 * AGUI-1b: minimal assistant-view chat over the AG-UI endpoint: streamed text, reasoning and tool
 * calls, run status, stop / steer / follow-up while a run is open, tool approval, and the delivery of
 * each message (queued, dropped, failed). Rendered by the /assistant/<agent>[/<threadId>] pages
 * (assistant-route-view.tsx).
 *
 * WID-3: the registered chat cards (question, choice, form, confirm) are declared to every run as
 * frontend tools; a card the run waits on is answered or dismissed in place (no Approve / Decline row).
 * While the run is parked on a card (its stream has ended; a new message is refused until the card is
 * answered or dismissed), a notice names the card and offers to dismiss it or stop the run; cards still
 * waiting are shown again when the chat is reopened (use-agent-chat → restorePending).
 *
 * CHAT-PAGE-1: the transcript opens on its newest page (20 messages) with a Load previous control at the
 * top while older messages exist; loading them keeps the view in place. The list opens at the bottom and
 * stays pinned there while content streams, until the user scrolls up; scrolling back down, sending, or
 * Jump to latest pins it again (use-sticky-transcript.ts).
 */
import * as React from 'react';
import { X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ChatMarkdown } from '@/components/assistant/message-markdown';
// TB-HOTFIX-REDACT: defensive re-redaction on the render path + the shared #364 toggle.
import { redactErrorText, stripNoticeDirectives } from '@/lib/agui/redact-error';
import { ErrorDetailsToggle } from '@/components/assistant/error-details-toggle';
import { ToolStateCard } from '@/components/assistant/tool-state-card';
import { WidgetToolCall } from '@/components/assistant/widgets/widget-tool-call';
import { assistantWidgetRegistry, type WidgetRegistry } from '@/components/assistant/widgets/registry';
import { parseStoredWidgetAnswer } from '@tourbillon/shared/widgets';
import { approvalCardCallFor } from '@/components/assistant/widgets/approval-card-binding';
import type { ToolCardStatus } from '@/components/assistant/widgets/fallback-card';
import type {
  AgentChatItem,
  AgentChatState,
  ParkedWidget,
  PendingToolDecision,
  ToolCallStatus,
  UserMessageDelivery,
} from '@/lib/agui/client/chat-state';
import type { AguiThreadRef } from '@/lib/agui/client/thread-bootstrap';
import type { AgentChatResult, AgentChatSendOptions } from '@/lib/agui/client/agent-chat-client';
import { cardKindName } from '@/lib/assistant/card-kind';
import { contextChipLabel, type OpenInChatContext } from '@/lib/assistant/open-in-chat';
import { assistantAgentPath } from '@/lib/assistant/sidebar';
import { feedbackTargets } from '@/lib/assistant/feedback';
import { MessageFeedback, useThreadFeedback } from './message-feedback';
import { useAgentChat, type AgentChatPhase } from './use-agent-chat';
import { ModelPicker } from './model-picker/model-picker';
import { ContextMeter } from './context-meter/context-meter';
import { DmActivityStripView } from './dm-activity';
import { DmConversationModal } from './dm-peek-dialog';
import { useAgentDms } from './use-agent-dms';
import {
  buildConversations,
  dmChipText,
  dmDirection,
  dmPeer,
  dmSnippet,
  dmStripSummary,
  dmTranscriptChips,
  mergeDmTranscriptTimeline,
  type AgentDm,
} from '@/lib/assistant/agent-dms';
import { AgentChatMenu } from './agent-chat-menu';
import { AgentAvatar } from './agent-avatar';
import type { AgentAvatarConfig } from '@tourbillon/shared/agent-avatar';
import { clearAgentChat, type AssistantOmSummary } from '@/lib/assistant/single-chat';
import { useStickyTranscript } from './use-sticky-transcript';
import { useTaskResultBusy } from '@/lib/assistant/task-result-busy';
import {
  chatSendKeyHint,
  DEFAULT_CHAT_SEND_KEY_MODE,
  resolveSendKeyGesture,
  type ChatSendKeyMode,
} from '@/lib/chat-send-key';
import { useChatSendKeyMode } from '@/components/chat/use-chat-send-key-mode';

const DELIVERY_LABEL: Partial<Record<UserMessageDelivery, string>> = {
  sending: 'Sending…',
  queued: 'Queued — runs after the current reply',
  dropped: 'Not sent — the run ended first',
  failed: 'Not sent',
  // TB-364 (A12/A14/A35): distinct labels — waiting is NOT queued ("runs after the current reply")
  // and discarded stays visible, greyed, "Not sent", never retried.
  waiting: 'Waiting — runs once the failed message above is resolved',
  retrying: 'Retrying…',
  discarded: 'Not sent',
};

/** TB-364 (A25/A26): technical details are bounded; a visible marker says text was cut. */
const TECHNICAL_RENDER_MAX = 2000;

/**
 * TB-364 (A24/A25/A20/A21, S3): the failure block under a failed user message. Friendly copy only
 * by default; Retry / Retry on another model / Discard; the technical toggle inserts
 * [data-error-details] into the DOM only when open (NEVER a native <details>) with aria-expanded
 * and aria-controls. The raw text is rendered as React TEXT (escaped) and bounded (A25/A26).
 * `detailsOpen` is the static-markup test seam.
 */
export function FailureBlock(props: {
  itemId: string;
  failure: NonNullable<Extract<AgentChatItem, { kind: 'user' }>['failure']>;
  attempts?: number;
  nextRetryAt?: number;
  retrying?: boolean;
  detailsOpen?: boolean;
  modelChoices?: { providerId: string; modelId: string; label?: string }[];
  onRetry?: (itemId: string) => void;
  onDiscard?: (itemId: string) => void;
  onRetryOtherModel?: (itemId: string, model: { providerId: string; modelId: string }) => void;
}) {
  const { itemId, failure, attempts, nextRetryAt, retrying } = props;
  const [open, setOpen] = React.useState(props.detailsOpen === true);
  const [menu, setMenu] = React.useState(false);
  const detailsId = `tb364-details-${itemId}`;
  // Countdown clock: Date.now() must not be read during render (react-hooks/purity), so the
  // "Retrying in N s" label reads the clock from state. The lazy init keeps the label
  // renderable without effects (renderToStaticMarkup tests, first paint); the effect refreshes
  // it as soon as a retry is pending and ticks every second while one runs.
  const [retryNow, setRetryNow] = React.useState(() => Date.now());
  React.useEffect(() => {
    if (!retrying || nextRetryAt === undefined) return;
    const tick = () => setRetryNow(Date.now());
    const first = setTimeout(tick, 0);
    const timer = setInterval(tick, 1000);
    return () => {
      clearTimeout(first);
      clearInterval(timer);
    };
  }, [retrying, nextRetryAt]);
  // TB-370-FIX1 (audit F11, A39, mutant M63): defensive view pass — the technical text is
  // rendered through stripNoticeDirectives(redactErrorText(…)) from '@/lib/agui/redact-error'
  // BEFORE any clamp/slice, exactly like `case 'notice'` below. A missed constructor upstream
  // (e.g. a history/live path that copies raw marker text onto `failure`) must never be able
  // to print a secret or a model directive here.
  const technical = stripNoticeDirectives(redactErrorText(failure.technical ?? ''));
  const shown = technical.length > TECHNICAL_RENDER_MAX ? `${technical.slice(0, TECHNICAL_RENDER_MAX)}… [truncated]` : technical;
  const autoCopy =
    failure.longWaitMs !== undefined
      ? 'Waiting for the service to recover — this can take a while.'
      : retrying && nextRetryAt !== undefined
        ? `Retrying in ${Math.max(0, Math.ceil((nextRetryAt - retryNow) / 1000))} s${attempts !== undefined ? ` (${Math.min(attempts, 3)} of 3)` : ''}`
        : null;
  return (
    <div
      className="w-[80%] rounded-md border border-destructive/40 bg-destructive/5 p-2 text-xs"
      data-item="user-failure"
      role="alert"
      aria-live="polite"
    >
      <p className="font-medium">{failure.friendly.title}</p>
      <p className="text-muted-foreground">{failure.friendly.hint}</p>
      {failure.toolRan ? (
        <p className="text-amber-700 dark:text-amber-400" data-warning="tool-ran">
          A tool already ran during this attempt — retrying may repeat its effect.
        </p>
      ) : failure.partial ? (
        <p className="text-muted-foreground" data-warning="partial">
          Part of the reply arrived before the failure — the incomplete output is kept below.
        </p>
      ) : null}
      {autoCopy ? <p className="text-muted-foreground">{autoCopy}</p> : null}
      <div className="mt-1 flex flex-wrap items-center gap-1">
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-action="retry"
          disabled={retrying || !props.onRetry}
          onClick={() => props.onRetry?.(itemId)}
        >
          {retrying ? 'Retrying…' : 'Retry'}
        </Button>
        {props.onRetryOtherModel ? (
          <Button type="button" size="sm" variant="outline" data-action="retry-other-model" disabled={retrying} onClick={() => setMenu((m) => !m)}>
            Retry on another model
          </Button>
        ) : null}
        {props.onDiscard ? (
          <Button type="button" size="sm" variant="ghost" data-action="discard" onClick={() => props.onDiscard?.(itemId)}>
            Discard
          </Button>
        ) : null}
        <button
          type="button"
          data-error-details-toggle=""
          aria-expanded={open}
          aria-controls={detailsId}
          className="ml-auto underline decoration-dotted text-muted-foreground"
          onClick={() => setOpen((o) => !o)}
        >
          {open ? 'Hide technical details' : 'Technical details'}
        </button>
      </div>
      {menu && props.onRetryOtherModel ? (
        <div className="mt-1 flex flex-col gap-1" data-retry-model-menu="">
          {(props.modelChoices ?? []).map((m) => (
            <button
              key={`${m.providerId}/${m.modelId}`}
              type="button"
              data-retry-model={`${m.providerId}/${m.modelId}`}
              className="text-left underline"
              onClick={() => {
                setMenu(false);
                props.onRetryOtherModel?.(itemId, { providerId: m.providerId, modelId: m.modelId });
              }}
            >
              {m.label ?? m.modelId}
            </button>
          ))}
          {(props.modelChoices ?? []).length === 0 ? <span className="text-muted-foreground">No other models available.</span> : null}
        </div>
      ) : null}
      {open ? (
        <pre id={detailsId} data-error-details="" className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-all text-[11px] text-muted-foreground">
          {shown}
        </pre>
      ) : null}
    </div>
  );
}

const STATUS_LABEL: Record<AgentChatState['status'], string> = {
  idle: 'Idle',
  starting: 'Starting…',
  running: 'Responding…',
  stopping: 'Stopping…',
};

function toolCardStatus(status: ToolCallStatus): ToolCardStatus {
  if (status === 'done') return 'done';
  if (status === 'error' || status === 'denied' || status === 'detached' || status === 'stopped') return 'failed';
  return 'running';
}

/** WID-3: how a widget call ended, read from its tool result: answered (with the answer) or dismissed. */
export function widgetOutcome(item: Extract<AgentChatItem, { kind: 'tool' }>): { answer?: unknown; dismissed: boolean } {
  if (item.result === undefined || item.status === 'error') return { dismissed: false };
  const stored = parseStoredWidgetAnswer(item.id, item.name, item.result);
  if (stored) return { answer: stored.answer, dismissed: false };
  try {
    const value = JSON.parse(item.result) as { widget?: unknown; dismissed?: unknown };
    return { dismissed: value?.widget === item.name && value?.dismissed === true };
  } catch {
    return { dismissed: false };
  }
}

/** Whether a tool name is a registered widget the user answers in place (no approve / decline row). */
const isAnsweredInPlace = (registry: WidgetRegistry, toolName: string) => Boolean(registry.latest(toolName)?.frontendTool);

interface WidgetHandlers {
  registry: WidgetRegistry;
  onWidgetAnswer?: (toolCallId: string, answer: unknown) => void;
  onWidgetDismiss?: (toolCallId: string) => void;
}

/**
 * #373: optional render probe. Production omits it. Tests pass a stable object and count calls
 * to prove a keystroke does not render the transcript, its rows, or the markdown parser.
 */
export interface AssistantRenderProbe {
  agent?: () => void;
  transcript?: () => void;
  item?: () => void;
  markdown?: () => void;
}

/**
 * CHAT-2: assistant text renders as markdown (message-markdown.tsx: code blocks and tables with copy
 * controls, no raw HTML). Plain tool calls render as tool-state cards (tool-state-card.tsx); tool
 * calls with a registered widget still go through the widget registry.
 *
 * #373: memoised on the row object and the widget handlers (not the handlers object). A parent
 * re-render that keeps those references does not re-parse the row.
 */
/** TB-364: the failed-message actions threaded into ItemView. */
interface UserItemActions {
  onRetry?: (itemId: string) => void;
  onDiscard?: (itemId: string) => void;
  onRetryOtherModel?: (itemId: string, model: { providerId: string; modelId: string }) => void;
  modelChoices?: { providerId: string; modelId: string; label?: string }[];
  detailsOpenByDefault?: boolean;
}

interface ItemViewProps {
  item: AgentChatItem;
  widgets: WidgetHandlers;
  userActions?: UserItemActions;
  renderProbe?: AssistantRenderProbe;
  /** TB-384-FIX2 partial E: "Show full result" click handler (stable reference). */
  onExpandResult?: (taskId: string) => void;
}

function itemViewPropsEqual(prev: ItemViewProps, next: ItemViewProps): boolean {
  return (
    prev.item === next.item &&
    prev.widgets.registry === next.widgets.registry &&
    prev.widgets.onWidgetAnswer === next.widgets.onWidgetAnswer &&
    prev.widgets.onWidgetDismiss === next.widgets.onWidgetDismiss &&
    // TB-383 gate §6: #370 threaded the failed-message actions through ItemView — the
    // comparator must not ignore them (identity: any new actions object re-renders).
    prev.userActions === next.userActions &&
    prev.renderProbe === next.renderProbe &&
    prev.onExpandResult === next.onExpandResult
  );
}

const ItemView = React.memo(function ItemView({ item, widgets, userActions, renderProbe, onExpandResult }: ItemViewProps) {
  renderProbe?.item?.();
  switch (item.kind) {
    case 'user': {
      // TB-364: failed and discarded messages stay in the transcript, greyed (A9/A14/A35).
      const grey = item.delivery === 'failed' || item.delivery === 'discarded';
      return (
        <div
          className={`flex flex-col items-end gap-1 ${grey ? 'opacity-60 grayscale' : ''}`}
          data-item="user"
          data-delivery={item.delivery}
          data-mode={item.mode}
        >
          <div
            className={`max-w-[80%] whitespace-pre-wrap rounded-lg px-3 py-2 text-sm ${
              grey ? 'bg-muted text-muted-foreground' : 'bg-primary text-primary-foreground'
            }`}
          >
            {item.text}
          </div>
          {item.mode === 'steer' && <span className="text-xs text-muted-foreground">Steer</span>}
          {DELIVERY_LABEL[item.delivery] && (
            <span className="text-xs text-muted-foreground">{DELIVERY_LABEL[item.delivery]}</span>
          )}
          {(item.delivery === 'failed' || item.delivery === 'retrying') && item.failure ? (
            <FailureBlock
              itemId={item.id}
              failure={item.failure}
              attempts={item.attempts}
              retrying={item.delivery === 'retrying'}
              nextRetryAt={item.nextRetryAt}
              detailsOpen={userActions?.detailsOpenByDefault}
              modelChoices={userActions?.modelChoices}
              onRetry={userActions?.onRetry}
              onDiscard={userActions?.onDiscard}
              onRetryOtherModel={userActions?.onRetryOtherModel}
            />
          ) : null}
        </div>
      );
    }
    case 'assistant':
      // A36 (PM Q8): an incomplete attempt stays and is marked (data-partial + accessible name).
      return (
        <div
          className="text-sm"
          data-item="assistant"
          data-streaming={item.streaming ? 'true' : 'false'}
          data-partial={item.partial ? 'true' : undefined}
          aria-label={item.partial ? 'Assistant reply (incomplete)' : undefined}
        >
          <ChatMarkdown text={item.text} onRender={renderProbe?.markdown} />
        </div>
      );
    case 'reasoning':
      return (
        <details className="text-xs text-muted-foreground" data-item="reasoning">
          <summary>Reasoning</summary>
          <div className="whitespace-pre-wrap">{item.text}</div>
        </details>
      );
    case 'notice': {
      if (item.ephemeral) return null;
      // TB-363 (A12): a task-progress notice is drawn from the item itself — never inside a tool
      // or reasoning card, never dependent on the model replying. The stage label, the full text
      // (ask for waiting_on_user, reason for failed) and the "reply here" line must be visible.
      // TB-HOTFIX-REDACT (MUST-3/MUST-4/M5): still ONE code path for every stage; the visible
      // line is defensively re-redacted and directive-stripped (legacy rows included), and the
      // failed stage's redacted technical text shows ONLY behind the #364 toggle
      // ([data-error-details-toggle] / [data-error-details], never a native <details>).
      const noticeText = stripNoticeDirectives(redactErrorText(item.text));
      // TB-370-FIX1 (audit N6, A42, mutant M64): the failed-stage toggle body gets the SAME
      // strip-after-redact pass as the visible line — a raw notice item handed straight to the
      // view (not built by taskProgressNoticeItem) must not print directives in the open toggle.
      const failedTechnical =
        item.stage === 'failed' && item.technical
          ? stripNoticeDirectives(redactErrorText(item.technical))
          : undefined;
      return (
        <div
          className="rounded-md border border-border/70 bg-muted/40 px-3 py-2 text-sm text-muted-foreground"
          data-item="notice"
          data-notice-kind={item.noticeKind}
          data-stage={item.stage}
        >
          {noticeText}
          {item.stage === 'done' && item.taskId ? (
            <>
              <a
                data-notice-expand=""
                data-task-id={item.taskId}
                href={`#task-${item.taskId}`}
                onClick={(e) => {
                  e.preventDefault();
                  onExpandResult?.(item.taskId as string);
                }}
              >
                Show full result
              </a>
              {item.resultExpansion ? (
                <div
                  className="mt-1 whitespace-pre-wrap rounded border border-border/60 bg-background/60 p-2 text-xs"
                  data-full-result=""
                  data-task-id={item.taskId}
                  data-loading={item.resultExpansion.loading ? 'true' : 'false'}
                  data-error={item.resultExpansion.error ? 'true' : 'false'}
                >
                  {item.resultExpansion.loading
                    ? 'Loading result…'
                    : item.resultExpansion.error
                      ? 'Could not load the result.'
                      : item.resultExpansion.text ?? 'No result stored.'}
                </div>
              ) : null}
            </>
          ) : null}
          {failedTechnical ? (
            <ErrorDetailsToggle technical={failedTechnical} initiallyOpen={item.detailsOpen} />
          ) : null}
        </div>
      );
    }
    case 'tool': {
      const outcome = widgetOutcome(item);
      const send = item.widgetSend;
      const busy = send?.phase === 'sending' || send?.phase === 'sent';
      return (
        <div data-item="tool" data-tool-status={item.status}>
          {approvalCardCallFor(item) || widgets.registry.latest(item.name) ? (
            <WidgetToolCall
              registry={widgets.registry}
              // WID-2: a finished createApproval / getApproval call shows the Board approval card.
              toolCall={approvalCardCallFor(item) ?? { toolCallId: item.id, toolName: item.name, args: item.argsText || undefined }}
              toolStatus={toolCardStatus(item.status)}
              answer={outcome.answer}
              dismissed={outcome.dismissed}
              // Only a call the run is waiting on takes an answer.
              answerable={item.status === 'suspended' && Boolean(widgets.onWidgetAnswer)}
              busy={busy && outcome.answer === undefined && !outcome.dismissed}
              attempt={send?.attempts ?? 0}
              onAnswer={
                widgets.onWidgetAnswer
                  ? ({ record }) => widgets.onWidgetAnswer?.(item.id, (record as { answer: unknown }).answer)
                  : undefined
              }
              onDismiss={widgets.onWidgetDismiss ? () => widgets.onWidgetDismiss?.(item.id) : undefined}
            />
          ) : (
            <ToolStateCard
              toolCallId={item.id}
              toolName={item.name}
              status={item.status}
              argsText={item.argsText}
              result={item.result}
            />
          )}
          {item.status === 'stopped' && (
            <p className="mt-1 text-xs text-muted-foreground">Run stopped — this card no longer takes an answer.</p>
          )}
        </div>
      );
    }
  }
}, itemViewPropsEqual);

export interface AgentChatViewProps {
  phase: AgentChatPhase;
  setupError: string | null;
  state: AgentChatState;
  draft: string;
  onDraftChange: (value: string) => void;
  onSend: () => void;
  onSteer: () => void;
  onStop: () => void;
  onToolDecision: (toolCallId: string, approved: boolean) => void;
  onDismissError: () => void;
  /** TB-364: failed-message actions (read-only display without them). */
  onRetryUser?: (itemId: string) => void;
  onDiscardUser?: (itemId: string) => void;
  onRetryUserOnModel?: (itemId: string, model: { providerId: string; modelId: string }) => void;
  /** TB-364 (A34): models offered by "Retry on another model" (enabled for the company). */
  retryModelChoices?: { providerId: string; modelId: string; label?: string }[];
  /** TB-364 (A25 test seam): render failure technical details open in static markup. */
  detailsOpenByDefault?: boolean;
  /** TB-364 x #373 (gate S6): the container's MEMOISED failed-message actions object. */
  userActions?: UserItemActions;
  /** OBS-2: footer under each finished assistant message (reactions), by Mastra message id. */
  assistantFooter?: (messageId: string) => React.ReactNode;
  /** CHAT-5: the thread's model picker, shown in the composer footer. */
  modelPicker?: React.ReactNode;
  /** UI-3: page context to send with the next message, shown as a removable chip. */
  contextChip?: OpenInChatContext | null;
  onRemoveContext?: () => void;
  /** WID-3: answer / dismiss a card the run waits on (cards are read-only without these). */
  onWidgetAnswer?: (toolCallId: string, answer: unknown) => void;
  onWidgetDismiss?: (toolCallId: string) => void;
  /** Widget registry (default: the assistant registry). */
  registry?: WidgetRegistry;
  /** WID-3: link to another chat of this agent (a card waiting there); no link without it. */
  chatHref?: (threadId: string) => string;
  /** DM-1: the agent's DM activity strip (read-only), shown above the message list. */
  dmActivity?: React.ReactNode;
  /**
   * DM-2: the agent's DMs (A2A mail) shown as chips in the transcript, merged by timestamp.
   * Display only: chips are neither model context nor stored thread content (see agent-dms.ts).
   */
  dms?: readonly AgentDm[];
  /** DM-2: this chat's agent (chips and the modal read each pair from its side). */
  agentId?: string;
  /** DM-2: start of the current conversation (epoch ms): chips cover DMs from that time on only. */
  dmThreadStartedAt?: number | null;
  /** DM-2: opens the conversation modal on this peer and message (from the strip or a chip). */
  onOpenDm?: (peerId?: string, messageId?: string) => void;
  /** ASYNC-0: the chat's ⋯ menu (Clear chat, Observational Memory), at the end of the chat chrome. */
  chatMenu?: React.ReactNode;
  /**
   * AGENT-AVATAR-UI: the agent's chosen avatar (shape + colour), shown at the head of the chat
   * chrome bar. Null/undefined keeps today's chrome (no avatar) — the default look is unchanged.
   */
  avatar?: AgentAvatarConfig | null;
  /** AGENT-AVATAR-UI: display name for the chat header avatar's initials. */
  agentName?: string;
  /** CHAT-SEND-KEY: which key sends (the stored preference, from useChatSendKeyMode). */
  sendKeyMode?: ChatSendKeyMode;
  /** CHAT-PAGE-1: load the previous transcript page (Load previous is shown while `state.history.hasMore`). */
  onLoadPrevious?: () => void;
  /** CHAT-PAGE-1: the scrolling message list (sticky-bottom binding). */
  scrollRef?: React.Ref<HTMLDivElement>;
  onScroll?: () => void;
  /** CHAT-PAGE-1: false once the user scrolled up; shows Jump to latest (with `onJumpToLatest`). */
  pinned?: boolean;
  onJumpToLatest?: () => void;
  /**
   * #373: when set, replaces the built-in composer. The live chat passes a composer that owns the
   * draft, so keystrokes do not re-render this view. Tests omit it and drive `draft` / `onDraftChange`.
   */
  composer?: React.ReactNode;
  /** #373: test-only render probe. Omitted in production. */
  renderProbe?: AssistantRenderProbe;
  /** PTTP-4 (#369): visible while a task-completion wake is being turned into a reply. */
  resultBusy?: { label: string } | null;
  /** TB-384-FIX2 partial E: "Show full result" handler (client.expandTaskResult). */
  onExpandResult?: (taskId: string) => void;
}

function cardLabel(argsText: string | undefined, args?: unknown): string | undefined {
  let value = args;
  if (value === undefined && argsText) {
    try {
      value = JSON.parse(argsText);
    } catch {
      return undefined;
    }
  }
  const a = value as { question?: unknown; title?: unknown } | null;
  const raw = typeof a?.question === 'string' ? a.question : typeof a?.title === 'string' ? a.title : undefined;
  const text = raw?.replace(/\s+/g, ' ').trim();
  if (!text) return undefined;
  return text.length > 120 ? `${text.slice(0, 119)}…` : text;
}

/**
 * WID-3: the card the run is parked on: as reported by the endpoint, else (no run open) the first card
 * of this chat still waiting for an answer.
 */
export function parkedCard(state: AgentChatState, registry: WidgetRegistry): ParkedWidget | null {
  if (state.parked) return state.parked;
  if (state.status !== 'idle') return null;
  const tool = state.pendingTools.find((t) => t.reason === 'tool_suspended' && isAnsweredInPlace(registry, t.toolName));
  if (!tool) return null;
  const item = state.items.find((it) => it.kind === 'tool' && it.id === tool.toolCallId) as
    | Extract<AgentChatItem, { kind: 'tool' }>
    | undefined;
  const label = cardLabel(item?.argsText, item ? undefined : tool.args);
  return { threadId: '', toolCallId: tool.toolCallId, toolName: tool.toolName, ...(label ? { label } : {}), elsewhere: false };
}

function ParkedNotice({
  parked,
  state,
  props,
}: {
  parked: ParkedWidget;
  state: AgentChatState;
  props: AgentChatViewProps;
}) {
  const kind = parkedCardKind(parked);
  const item = state.items.find((it) => it.kind === 'tool' && it.id === parked.toolCallId);
  const dismissable = !parked.elsewhere && item?.kind === 'tool' && item.status === 'suspended' && Boolean(props.onWidgetDismiss);
  const href = parked.elsewhere && props.chatHref ? props.chatHref(parked.threadId) : undefined;
  return (
    <div
      role="status"
      className="mx-4 flex flex-wrap items-center justify-between gap-2 rounded-md border p-2 text-sm"
      data-parked-widget={parked.toolCallId}
      data-parked-elsewhere={parked.elsewhere ? 'true' : 'false'}
    >
      {parked.elsewhere ? (
        // ASYNC-0 (Slice B): a card left on an earlier conversation (e.g. before Clear chat) cannot be
        // answered here; stopping its run frees the agent to continue in this conversation.
        <span>
          {'A ' + kind + ' from an earlier conversation'}
          {parked.label ? ` (“${parked.label}”)` : ''} is still waiting for an answer. Stop it to continue here.
        </span>
      ) : (
        <span>
          {'The ' + kind}
          {parked.label ? ` (“${parked.label}”)` : ''} is waiting for your answer. Answer or dismiss it, or stop the run,
          to send a new message.
        </span>
      )}
      <div className="flex gap-2">
        {href && (
          <a className="text-sm underline" href={href}>
            Open that chat
          </a>
        )}
        {dismissable && (
          <Button type="button" size="sm" variant="outline" onClick={() => props.onWidgetDismiss?.(parked.toolCallId)}>
            Dismiss card
          </Button>
        )}
        <Button type="button" size="sm" variant="outline" onClick={props.onStop} data-parked-stop>
          {parked.elsewhere ? 'Stop it and continue here' : 'Stop'}
        </Button>
      </div>
    </div>
  );
}

/** "approval card", "choice card", … for a parked card (shared map, lib/assistant/card-kind.ts). */
export function parkedCardKind(parked: Pick<ParkedWidget, 'toolName'>): string {
  return cardKindName(parked.toolName);
}

/** Slice B: the waiting card as the Clear chat confirm names it, e.g. `choice card (“Pick a plan”)`. */
export function pendingCardDescription(parked: ParkedWidget | null): string | null {
  if (!parked) return null;
  return parkedCardKind(parked) + (parked.label ? ` (“${parked.label}”)` : '');
}

/** UI-3: the page context (from an Open in chat link) waiting to go with the next message. */
export function ContextChip({ context, onRemove }: { context: OpenInChatContext; onRemove?: () => void }) {
  const label = contextChipLabel(context);
  return (
    <div
      data-slot="context-chip"
      data-context-type={context.contextType}
      data-context-id={context.contextId}
      title={`${label} — sent with your next message`}
      className="flex w-fit max-w-full items-center gap-1 rounded-md border bg-muted/40 px-2 py-0.5 text-xs"
    >
      <span className="truncate">{label}</span>
      <Button type="button" size="icon-xs" variant="ghost" aria-label="Remove context" onClick={onRemove}>
        <X />
      </Button>
    </div>
  );
}

function PendingTool({ tool, onDecision }: { tool: PendingToolDecision; onDecision: AgentChatViewProps['onToolDecision'] }) {
  return (
    <div className="flex items-center justify-between gap-2 rounded-md border p-2 text-sm" data-pending-tool={tool.toolCallId}>
      <span>
        {tool.reason === 'tool_approval' ? 'Approve' : 'Continue'} <span className="font-mono">{tool.toolName}</span>?
      </span>
      <div className="flex gap-2">
        <Button type="button" size="sm" onClick={() => onDecision(tool.toolCallId, true)}>
          Approve
        </Button>
        <Button type="button" size="sm" variant="outline" onClick={() => onDecision(tool.toolCallId, false)}>
          Decline
        </Button>
      </div>
    </div>
  );
}

/**
 * DM-2: one DM as a quiet chip in the transcript (display only — never model context, never stored).
 * The chip keeps the message to one line; expanding peeks the body inline, and "Open conversation"
 * opens the conversation modal on this message.
 */
export const DmChatChip = React.memo(function DmChatChip({
  mail,
  agentId,
  onOpenDm,
}: {
  mail: AgentDm;
  agentId: string;
  onOpenDm?: (peerId?: string, messageId?: string) => void;
}) {
  const dir = dmDirection(mail, agentId);
  const peer = dmPeer(mail, agentId);
  const snippet = dmSnippet(mail.body);
  return (
    <div className="flex flex-col items-start gap-1" data-dm-chip={mail.id} data-dm-peer={peer.id} data-dm-direction={dir}>
      <details className="max-w-[80%] rounded-md border p-2 text-xs text-muted-foreground">
        <summary className="cursor-pointer select-none">
          {dmChipText(mail, agentId)}
          {snippet ? ` · ${snippet}` : ''}
        </summary>
        <div className="mt-1 space-y-1.5">
          <ChatMarkdown text={mail.body} />
          {onOpenDm ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-dm-open-conversation={mail.id}
              onClick={() => onOpenDm(peer.id, mail.id)}
            >
              Open conversation
            </Button>
          ) : null}
        </div>
      </details>
    </div>
  );
});

interface ChatTranscriptProps {
  state: AgentChatState;
  registry: WidgetRegistry;
  onWidgetAnswer?: AgentChatViewProps['onWidgetAnswer'];
  onWidgetDismiss?: AgentChatViewProps['onWidgetDismiss'];
  onToolDecision: AgentChatViewProps['onToolDecision'];
  assistantFooter?: AgentChatViewProps['assistantFooter'];
  agentId?: string;
  dms?: readonly AgentDm[];
  dmThreadStartedAt?: number | null;
  onOpenDm?: AgentChatViewProps['onOpenDm'];
  onLoadPrevious?: () => void;
  scrollRef?: React.Ref<HTMLDivElement>;
  onScroll?: () => void;
  pinned?: boolean;
  onJumpToLatest?: () => void;
  userActions?: UserItemActions;
  renderProbe?: AssistantRenderProbe;
  /** PTTP-4 (#369): visible while a task-completion wake is being turned into a reply. */
  resultBusy?: { label: string } | null;
  /** TB-384-FIX2 partial E: forwarded to done-notice "Show full result". */
  onExpandResult?: (taskId: string) => void;
}

function transcriptPropsEqual(prev: ChatTranscriptProps, next: ChatTranscriptProps): boolean {
  return (
    prev.state === next.state &&
    prev.registry === next.registry &&
    prev.onWidgetAnswer === next.onWidgetAnswer &&
    prev.onWidgetDismiss === next.onWidgetDismiss &&
    prev.onToolDecision === next.onToolDecision &&
    prev.assistantFooter === next.assistantFooter &&
    prev.agentId === next.agentId &&
    prev.dms === next.dms &&
    prev.dmThreadStartedAt === next.dmThreadStartedAt &&
    prev.onOpenDm === next.onOpenDm &&
    prev.onLoadPrevious === next.onLoadPrevious &&
    prev.scrollRef === next.scrollRef &&
    prev.onScroll === next.onScroll &&
    prev.pinned === next.pinned &&
    prev.onJumpToLatest === next.onJumpToLatest &&
    prev.userActions === next.userActions &&
    prev.renderProbe === next.renderProbe &&
    prev.resultBusy?.label === next.resultBusy?.label &&
    prev.onExpandResult === next.onExpandResult
  );
}

/**
 * The message list. Memoised so a composer keystroke (draft is not a prop) does not rebuild rows
 * or re-parse markdown (#373). No hooks: tree-walk tests call this function directly.
 */
const ChatTranscript = React.memo(function ChatTranscript(props: ChatTranscriptProps) {
  props.renderProbe?.transcript?.();
  // Destructured, not `ref={props.scrollRef}`: the refs rule types anything passed to a JSX
  // ref attribute as a ref and (bug) leaks that onto the whole props object, flagging every
  // sibling props.* read — upstream false positive react/react#37507; destructuring is the
  // workaround until the compiler fix ships.
  const { scrollRef } = props;
  const widgets: WidgetHandlers = {
    registry: props.registry,
    onWidgetAnswer: props.onWidgetAnswer,
    onWidgetDismiss: props.onWidgetDismiss,
  };
  const { state } = props;
  const runOpen = state.status !== 'idle';
  const footers = props.assistantFooter ? feedbackTargets(state.items, runOpen) : null;
  // DM-2: merge the agent's DMs into the transcript rows by timestamp (display only — chips are not
  // model context and never join a message sent to the model). Keys and order are stable across polls.
  const chips =
    props.agentId && props.dms && props.dms.length > 0
      ? dmTranscriptChips(props.dms, { threadStartedAt: props.dmThreadStartedAt })
      : [];
  const rows = mergeDmTranscriptTimeline(state.items, chips);
  // TB-364: failed-message actions threaded to ItemView (read-only when none are provided).
  // #373 x TB-364 (gate S6): the object is built (and memoised) by the container and threaded
  // through props — ChatTranscript stays hook-free, so a container re-render must not churn it.
  const userActions = props.userActions;
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div
        ref={scrollRef}
        onScroll={props.onScroll}
        className="relative flex-1 space-y-3 overflow-y-auto p-4"
        aria-live="polite"
        data-transcript
        data-pinned={props.pinned === false ? 'false' : 'true'}
      >
        {state.history?.hasMore && props.onLoadPrevious ? (
          <div className="flex justify-center" data-load-previous>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              disabled={state.history.loading}
              aria-busy={state.history.loading || undefined}
              onClick={props.onLoadPrevious}
            >
              {state.history.loading ? 'Loading…' : 'Load previous'}
            </Button>
          </div>
        ) : null}
        {rows.map((row) => {
          if (row.kind === 'dm') {
            return <DmChatChip key={row.key} mail={row.mail} agentId={props.agentId ?? ''} onOpenDm={props.onOpenDm} />;
          }
          const footerFor = footers?.get(row.item.id);
          return (
            <React.Fragment key={row.key}>
              <ItemView item={row.item} widgets={widgets} userActions={userActions} renderProbe={props.renderProbe} onExpandResult={props.onExpandResult} />
              {footerFor && props.assistantFooter?.(footerFor)}
            </React.Fragment>
          );
        })}
        {props.resultBusy ? (
          <p className="text-sm text-muted-foreground" data-item="busy" data-busy="task-result" aria-busy="true">
            {props.resultBusy.label}
          </p>
        ) : null}
        {state.pendingTools
          .filter((tool) => !(tool.reason === 'tool_suspended' && isAnsweredInPlace(widgets.registry, tool.toolName)))
          .map((tool) => (
            <PendingTool key={tool.toolCallId} tool={tool} onDecision={props.onToolDecision} />
          ))}
      </div>
      {props.pinned === false && props.onJumpToLatest ? (
        <div className="pointer-events-none absolute inset-x-0 bottom-2 flex justify-center" data-jump-to-latest>
          <Button type="button" size="sm" variant="secondary" className="pointer-events-auto shadow" onClick={props.onJumpToLatest}>
            Jump to latest
          </Button>
        </div>
      ) : null}
    </div>
  );
}, transcriptPropsEqual);

interface ComposerFormProps {
  state: AgentChatState;
  draft: string;
  onDraftChange: (value: string) => void;
  onSend: () => void;
  onSteer: () => void;
  onStop: () => void;
  sendKeyMode: ChatSendKeyMode;
  registry: WidgetRegistry;
  modelPicker?: React.ReactNode;
  contextChip?: OpenInChatContext | null;
  onRemoveContext?: () => void;
}

/**
 * The composer markup. A plain function (no hooks) so AgentChatView can inline it: send-key tests
 * walk the element tree and expect the textarea as a child, not behind a component boundary.
 */
function composerForm(props: ComposerFormProps): React.ReactElement {
  const { state, draft, sendKeyMode } = props;
  const runOpen = state.status !== 'idle';
  const parked = parkedCard(state, props.registry);
  const canSend = draft.trim().length > 0 && state.status !== 'stopping';
  return (
    <form
      className="flex flex-col gap-2 border-t p-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (canSend) props.onSend();
      }}
    >
      {props.contextChip ? <ContextChip context={props.contextChip} onRemove={props.onRemoveContext} /> : null}
      <textarea
        aria-label="Message"
        className="min-h-16 w-full resize-none rounded-md border bg-transparent p-2 text-sm"
        value={draft}
        onChange={(e) => props.onDraftChange(e.target.value)}
        placeholder={runOpen ? 'Send a follow-up or steer the reply' : 'Message the agent'}
        onKeyDown={(e) => {
          // CHAT-SEND-KEY: one shared helper decides send / newline for every composer.
          const gesture = resolveSendKeyGesture(e, { mode: sendKeyMode, runOpen });
          if (!gesture) return;
          // S296-S4: the send chord is always swallowed, even when there is nothing to send
          // (empty draft / stopping) - no stray newline; the send itself still needs content.
          e.preventDefault();
          // S301-S3 (Refs #301, PM decision): while `stopping` the swallowed press stays SILENT -
          // no second send/steer, no toast, no composer "stopping" hint. Pinned by
          // agent-chat-stopping-silent.test.ts; do not add press feedback here.
          if (!canSend) return;
          if (gesture === 'steer') props.onSteer();
          else props.onSend();
        }}
      />
      <div className="flex items-center gap-2">
        {props.modelPicker ? <div data-composer-model-picker>{props.modelPicker}</div> : null}
        <span
          className="text-xs text-muted-foreground"
          data-run-status
          data-parked={parked ? 'true' : undefined}
          data-reconnecting={state.reconnecting ? 'true' : undefined}
        >
          {parked && state.status === 'idle'
            ? 'Waiting for your answer'
            : state.reconnecting
              ? 'Reconnecting…'
              : STATUS_LABEL[state.status]}
        </span>
        <span className="text-xs text-muted-foreground" data-send-key-hint data-send-key-mode={sendKeyMode}>
          {chatSendKeyHint(sendKeyMode, { running: runOpen })}
        </span>
        <div className="flex-1" />
        {runOpen && (
          <>
            <Button type="button" size="sm" variant="outline" disabled={!canSend} onClick={props.onSteer}>
              Steer
            </Button>
            <Button type="button" size="sm" variant="outline" disabled={state.status === 'stopping'} onClick={props.onStop}>
              Stop
            </Button>
          </>
        )}
        <Button type="submit" size="sm" disabled={!canSend}>
          {runOpen ? 'Follow up' : 'Send'}
        </Button>
      </div>
    </form>
  );
}

type DraftDelivery = Promise<AgentChatResult | undefined> | AgentChatResult | undefined;

export interface ChatComposerHandle {
  clear: () => void;
}

/**
 * #373: the live composer's draft lives here, not in the transcript parent. Keystrokes re-render
 * only this component. A refused send puts the text back when the box is still empty.
 */
const IsolatedChatComposer = React.forwardRef<
  ChatComposerHandle,
  {
    state: AgentChatState;
    sendKeyMode: ChatSendKeyMode;
    registry: WidgetRegistry;
    onSend: (text: string) => DraftDelivery;
    onSteer: (text: string) => DraftDelivery;
    onStop: () => void;
    modelPicker?: React.ReactNode;
    contextChip?: OpenInChatContext | null;
    onRemoveContext?: () => void;
  }
>(function IsolatedChatComposer(props, ref) {
  const [draft, setDraft] = React.useState('');
  React.useImperativeHandle(ref, () => ({ clear: () => setDraft('') }), []);
  const fire = (kind: 'send' | 'steer') => {
    const text = draft;
    if (!text.trim() || props.state.status === 'stopping') return;
    const pending = (kind === 'steer' ? props.onSteer : props.onSend)(text);
    if (!pending) return;
    setDraft('');
    void Promise.resolve(pending).then((r) => {
      if (r && r.ok === false) setDraft((current) => (current === '' ? text : current));
    });
  };
  return composerForm({
    state: props.state,
    draft,
    onDraftChange: setDraft,
    onSend: () => fire('send'),
    onSteer: () => fire('steer'),
    onStop: props.onStop,
    sendKeyMode: props.sendKeyMode,
    registry: props.registry,
    modelPicker: props.modelPicker,
    contextChip: props.contextChip,
    onRemoveContext: props.onRemoveContext,
  });
});

/** Stateless view (tested with react-dom/server). */
export function AgentChatView(props: AgentChatViewProps) {
  const { phase, setupError, state, draft, scrollRef } = props;
  if (phase === 'connecting') {
    return <p className="p-6 text-sm text-muted-foreground">Opening chat…</p>;
  }
  if (phase === 'error') {
    return (
      <p role="alert" className="p-6 text-sm text-destructive">
        {setupError ?? 'Could not open the chat'}
      </p>
    );
  }
  const registry = props.registry ?? assistantWidgetRegistry;
  // CHAT-SEND-KEY: the host may hold the preference (the container reads it from localStorage);
  // without it the view keeps today's binding, Enter sends.
  const sendKeyMode = props.sendKeyMode ?? DEFAULT_CHAT_SEND_KEY_MODE;
  const parked = parkedCard(state, registry);
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-agent-chat data-status={state.status}>
      {props.dmActivity || props.chatMenu || props.avatar ? (
        <div className="flex min-h-9 items-center gap-2 border-b px-4 py-1" data-chat-chrome>
          {props.avatar ? (
            <AgentAvatar name={props.agentName ?? 'Agent'} config={props.avatar} size="row" />
          ) : null}
          <div className="min-w-0 flex-1">{props.dmActivity ?? null}</div>
          {props.chatMenu ?? null}
        </div>
      ) : null}
      <ChatTranscript
        state={state}
        registry={registry}
        userActions={
          props.userActions ??
          (props.onRetryUser || props.onDiscardUser || props.onRetryUserOnModel ||
           props.retryModelChoices || props.detailsOpenByDefault
            ? {
                onRetry: props.onRetryUser,
                onDiscard: props.onDiscardUser,
                onRetryOtherModel: props.onRetryUserOnModel,
                modelChoices: props.retryModelChoices,
                detailsOpenByDefault: props.detailsOpenByDefault,
              }
            : undefined)
        }
        onWidgetAnswer={props.onWidgetAnswer}
        onWidgetDismiss={props.onWidgetDismiss}
        onToolDecision={props.onToolDecision}
        assistantFooter={props.assistantFooter}
        agentId={props.agentId}
        dms={props.dms}
        dmThreadStartedAt={props.dmThreadStartedAt}
        onOpenDm={props.onOpenDm}
        onLoadPrevious={props.onLoadPrevious}
        scrollRef={scrollRef}
        onScroll={props.onScroll}
        pinned={props.pinned}
        onJumpToLatest={props.onJumpToLatest}
        renderProbe={props.renderProbe}
        resultBusy={props.resultBusy}
        onExpandResult={props.onExpandResult}
      />
      {parked && <ParkedNotice parked={parked} state={state} props={props} />}
      {state.error && !state.reconnecting && (
        <div role="alert" className="mx-4 flex items-center justify-between gap-2 rounded-md border border-destructive/40 p-2 text-sm" data-error={state.error.kind}>
          <span>{state.error.message}</span>
          <Button type="button" size="sm" variant="ghost" onClick={props.onDismissError}>
            Dismiss
          </Button>
        </div>
      )}
      {props.composer ??
        composerForm({
          state,
          draft,
          onDraftChange: props.onDraftChange,
          onSend: props.onSend,
          onSteer: props.onSteer,
          onStop: props.onStop,
          sendKeyMode,
          registry,
          modelPicker: props.modelPicker,
          contextChip: props.contextChip,
          onRemoveContext: props.onRemoveContext,
        })}
    </div>
  );
}

/**
 * Link to the agent's chat. ASYNC-0 (Slice A): one conversation per agent, so the link is the agent
 * path `/assistant/<agent url key>` (lib/assistant/sidebar.ts assistantAgentPath) and never names a thread.
 */
export function agentChatHref(agentKey: string): string {
  return assistantAgentPath(agentKey);
}

/** WID-3: the chat cards, declared to every run as frontend tools (the server offers only those it knows). */
const CHAT_CARD_TOOLS = assistantWidgetRegistry.frontendTools();

/**
 * DM-2: the conversation cut-off time (ms) for transcript chips. The thread's own start time when
 * the bootstrap answer carries it (see thread-bootstrap.ts), else the moment this client first saw
 * the thread — snapshotted per thread identity, so it never wanders between renders and the clock
 * is never called mid-render.
 */
const UNKNOWN_THREAD_START = new WeakMap<object, number>();
function threadStartMs(thread: { threadId: string; threadCreatedAt?: string }): number {
  const known = thread.threadCreatedAt ? Date.parse(thread.threadCreatedAt) : Number.NaN;
  if (!Number.isNaN(known)) return known;
  const seen = UNKNOWN_THREAD_START.get(thread);
  if (seen !== undefined) return seen;
  const now = Date.now();
  UNKNOWN_THREAD_START.set(thread, now);
  return now;
}

/**
 * @internal TEST SEAM ONLY — S302-S1 (Refs #302). Not part of the module's public surface.
 * These are the container's two live-dependency hooks: agent-chat-avatar-header.test.ts,
 * agent-chat-typing-render.test.ts, agent-chat-composer-live.test.ts and
 * agent-chat-keystroke-latency.test.ts swap them for stubs before rendering (the real ones need a
 * browser store / an open AG-UI run), and the container reads them AT CALL TIME while shipping
 * the real implementations, so no app-visible behaviour depends on this object. Because the seam
 * is typed from the imports above, renaming
 * either hook (or its import path) is a compile error in that test rather than a silent
 * string-match on a require interception.
 */
export const __test__ = {
  useAgentChat,
  useChatSendKeyMode,
};
// S309-S4 (Refs #301): freeze in production builds only (positive check: Next replaces
// process.env.NODE_ENV statically; the tsx test runner never runs with NODE_ENV=production, so
// the seam stays swappable under tests and mutable under Fast Refresh). Same idiom as pane.
if (process.env.NODE_ENV === 'production') {
  Object.freeze(__test__);
}

/**
 * Chat with one agent. `agentId` is used for the API calls; `agentKey` (the agent's url key, default
 * `agentId`) for the page link, so the address bar keeps the canonical `/assistant/<url key>`.
 * ASYNC-0: the agent's one conversation (its pinned active thread, Slice B). Clear chat (⋯ menu)
 * starts a fresh one in place (lib/assistant/single-chat.ts); there is no New chat and no thread
 * switching. A remount (e.g. switching agents and back) reopens the pinned thread from the server.
 */
export function AgentChat({
  agentId,
  agentKey,
  threadId,
  initialContext,
  companyId,
  avatar,
  agentName,
  renderProbe,
}: {
  agentId: string;
  agentKey?: string;
  threadId?: string;
  /** DM-1: active company; with it the chat shows the agent's DM activity strip. */
  companyId?: string;
  /** UI-3: page context from an Open in chat link; sent with the first message unless removed. */
  initialContext?: OpenInChatContext;
  /**
   * AGENT-AVATAR-UI (S297-S6): forwarded to the view's chat chrome header — the conditional JSX
   * spread in assistant-route-view.tsx is not excess-property-checked by TS, so the container must
   * declare these props itself (untyped extras are silently dropped and the avatar never renders).
   */
  avatar?: AgentAvatarConfig | null;
  /** AGENT-AVATAR-UI: display name for the chat header avatar's initials (forwarded to the view). */
  agentName?: string;
  /** #373: test-only render probe. Omitted by every production caller. */
  renderProbe?: AssistantRenderProbe;
}) {
  renderProbe?.agent?.();
  const linkKey = agentKey ?? agentId;
  // The address bar shows the agent path (never a thread): a reload reopens the agent's current conversation.
  const onThreadOpened = React.useCallback(
    (_ref: AguiThreadRef) => {
      if (typeof window === 'undefined') return;
      const href = agentChatHref(linkKey);
      if (window.location.pathname + window.location.search !== href) window.history.replaceState(null, '', href);
    },
    [linkKey],
  );
  // ASYNC-0: after Clear chat, the fresh thread (else the given one, else the agent's pinned active thread).
  const [clearedThreadId, setClearedThreadId] = React.useState<string | undefined>(undefined);
  const activeThreadId = clearedThreadId ?? threadId;
  // S302-S1 (Refs #302): called through this module's test seam (the real hooks, by default) so
  // the container-level render tests can stub them without require-cache interception.
  const chat = __test__.useAgentChat({ agentId, threadId: activeThreadId, tools: CHAT_CARD_TOOLS, onThreadOpened });
  const feedback = useThreadFeedback(agentId, chat.thread?.threadId ?? null);
  // Slice B: OM mode for the ⋯ menu, from the thread open (GET …/threads) or the last Clear.
  const [clearedOm, setClearedOm] = React.useState<AssistantOmSummary | undefined>(undefined);
  const observationalMemory = clearedOm ?? chat.thread?.observationalMemory ?? null;
  const parkedNow = parkedCard(chat.state, assistantWidgetRegistry);
  // PTTP-4: one busy row while a task-completion wake is in flight. Stable while typing.
  const resultBusy = useTaskResultBusy(chat.state.items, Boolean(chat.state.error));
  // CHAT-PAGE-1: open at the bottom, stay pinned while content streams, until the user scrolls up.
  // A new thread (Clear chat) remounts nothing, so the key resets the binding through `ready`.
  const scroll = useStickyTranscript(
    [chat.state.items, chat.state.pendingTools, chat.thread?.threadId, resultBusy?.label],
    chat.phase === 'ready',
  );
  const { ref: scrollRef, onScroll, pinned, pin, beforePrepend, afterPrepend } = scroll;
  const loadPrevious = React.useCallback(() => {
    beforePrepend();
    void Promise.resolve(chat.loadPrevious()).finally(afterPrepend);
  }, [beforePrepend, afterPrepend, chat.loadPrevious]);
  // #373: the draft lives in IsolatedChatComposer. This ref clears it on Clear chat.
  const composerRef = React.useRef<ChatComposerHandle>(null);
  const [context, setContext] = React.useState<OpenInChatContext | null>(initialContext ?? null);
  // CHAT-SEND-KEY: the browser's "Send message with" pref; live, so a flip re-binds the composer.
  const [sendKeyMode] = __test__.useChatSendKeyMode();
  // CTX-1: reload the context meter on open, after each turn (back to idle) and on a model change.
  const [modelRev, setModelRev] = React.useState(0);
  const bumpModelRev = React.useCallback(() => setModelRev((n) => n + 1), []);
  const meterRefreshKey =
    chat.state.status === 'idle' ? `idle:${chat.state.items.length}:${chat.state.runId ?? ''}:${modelRev}` : null;
  const deliver = React.useCallback(
    (
      text: string,
      fn: ((text: string, opts?: AgentChatSendOptions) => Promise<AgentChatResult> | undefined) | undefined,
    ): Promise<AgentChatResult | undefined> | undefined => {
      if (!text.trim() || !fn) return undefined;
      const sentContext = context;
      // CHAT-PAGE-1: sending re-pins the transcript to the bottom.
      pin('send');
      setContext(null);
      const result = fn(text, sentContext ? { context: sentContext } : undefined);
      return Promise.resolve(result).then((r) => {
        // Keep the context chip when the send was refused (e.g. 409). The composer puts the text back.
        if (r && !r.ok && sentContext) setContext((current) => current ?? sentContext);
        return r;
      });
    },
    [context, pin, setContext],
  );
  const onSendDraft = React.useCallback((text: string) => deliver(text, chat.send), [deliver, chat.send]);
  const onSteerDraft = React.useCallback((text: string) => deliver(text, chat.steer), [deliver, chat.steer]);
  const onStop = React.useCallback(() => {
    void chat.abort();
  }, [chat.abort]);
  const onToolDecision = React.useCallback(
    (id: string, approved: boolean) => {
      void chat.respondToTool(id, approved);
    },
    [chat.respondToTool],
  );
  const onWidgetAnswer = React.useCallback(
    (id: string, answer: unknown) => {
      void chat.answerWidget(id, answer);
    },
    [chat.answerWidget],
  );
  const onWidgetDismiss = React.useCallback(
    (id: string) => {
      void chat.dismissWidget(id);
    },
    [chat.dismissWidget],
  );
  const onJumpToLatest = React.useCallback(() => pin('jump'), [pin]);
  const onRemoveContext = React.useCallback(() => setContext(null), [setContext]);
  const ignoreDraft = React.useCallback((_value: string) => {}, []);
  const noop = React.useCallback(() => {}, []);
  // DM-2: one client-side read of the agent's DMs (polled while the page is visible) feeds the
  // transcript chips, the strip and the conversation modal. Display only — sendToAgent is unchanged.
  const dms = useAgentDms(companyId, agentId);
  const dmConversations = React.useMemo(() => buildConversations(dms.mails, agentId), [dms.mails, agentId]);
  const dmSummary = React.useMemo(() => dmStripSummary(dmConversations), [dmConversations]);
  // Start time (ms) of this conversation (the chips cut-off): the true thread start when the API
  // carries it, else the client-side time this chat was opened (snapshotted once per thread by
  // `threadStartMs`). Clear chat begins a new conversation (chips after that only); the modal
  // keeps showing the full durable history either way.
  const dmThreadStartedAt = chat.thread ? threadStartMs(chat.thread) : null;
  // The conversation modal (opened from the strip or a chip). `key` remounts it per open, so the
  // selection and the read-marks (client-only, no server unread state) start fresh each time.
  const [dmModal, setDmModal] = React.useState<{ open: boolean; seq: number; peerId?: string; messageId?: string }>({
    open: false,
    seq: 0,
  });
  const openDm = React.useCallback((peerId?: string, messageId?: string) => {
    setDmModal((s) => ({ open: true, seq: s.seq + 1, ...(peerId ? { peerId } : {}), ...(messageId ? { messageId } : {}) }));
  }, [setDmModal]);
  // TB-364 (A34): models offered by "Retry on another model" — the current provider's enabled
  // models, fetched lazily while a failed message is on screen (server refuses disabled providers).
  const [retryModelChoices, setRetryModelChoices] = React.useState<
    { providerId: string; modelId: string; label?: string }[]
  >([]);
  const hasFailedUser = chat.state.items.some((it) => it.kind === 'user' && it.delivery === 'failed');
  const retryChoicesThreadId = chat.thread?.threadId;
  React.useEffect(() => {
    if (!hasFailedUser || !retryChoicesThreadId) return;
    let live = true;
    void (async () => {
      try {
        const cur = (await fetch(
          `/api/assistant/agents/${encodeURIComponent(agentId)}/threads/${encodeURIComponent(retryChoicesThreadId)}/model`,
        ).then((r) => (r.ok ? r.json() : null))) as { model?: { providerId?: string } } | null;
        const providerId = cur?.model?.providerId;
        if (!providerId) return;
        const body = (await fetch(`/api/models?providerId=${encodeURIComponent(providerId)}`).then((r) =>
          r.ok ? r.json() : null,
        )) as { models?: { id?: string; name?: string }[] } | null;
        const models = Array.isArray(body?.models) ? body!.models!.filter((m) => typeof m.id === 'string') : [];
        if (live) {
          setRetryModelChoices(
            models.slice(0, 12).map((m) => ({ providerId, modelId: m.id as string, label: m.name ?? m.id })),
          );
        }
      } catch {
        /* the menu shows "No other models available." */
      }
    })();
    return () => {
      live = false;
    };
  }, [hasFailedUser, retryChoicesThreadId, agentId]);
  // TB-364 x #373 (gate S6): the failed-message actions object is MEMOISED here (the only
  // hookful component in the chain) and threaded down, so memoised ChatTranscript/ItemView
  // rows do not churn on every container render that only makes new handler closures.
  const chatRef = React.useRef(chat);
  React.useEffect(() => {
    chatRef.current = chat;
  }, [chat]);
  const userActions = React.useMemo<UserItemActions>(
    () => ({
      onRetry: (id: string) => {
        void chatRef.current.retry(id);
      },
      onDiscard: (id: string) => {
        void chatRef.current.discard(id);
      },
      onRetryOtherModel: (id: string, model: { providerId: string; modelId: string }) => {
        void chatRef.current.retry(id, model);
      },
      modelChoices: retryModelChoices,
    }),
    [retryModelChoices],
  );
  const feedbackMap = feedback.feedback;
  const saveFeedback = feedback.save;
  const assistantFooter = React.useCallback(
    (messageId: string) => (
      <MessageFeedback key={messageId} messageId={messageId} saved={feedbackMap[messageId] ?? null} onSave={saveFeedback} />
    ),
    [feedbackMap, saveFeedback],
  );
  const modelPicker = chat.thread ? (
    <div className="flex items-center gap-2">
      <ModelPicker
        agentId={agentId}
        threadId={chat.thread.threadId}
        disabled={chat.state.status !== 'idle'}
        onStateChange={bumpModelRev}
      />
      <ContextMeter agentId={agentId} threadId={chat.thread.threadId} refreshKey={meterRefreshKey} />
    </div>
  ) : undefined;
  return (
    <>
      <AgentChatView
      phase={chat.phase}
      setupError={chat.setupError}
      state={chat.state}
      draft=""
      onDraftChange={ignoreDraft}
      onSend={noop}
      onSteer={noop}
      onStop={onStop}
      onToolDecision={onToolDecision}
      onWidgetAnswer={onWidgetAnswer}
      onWidgetDismiss={onWidgetDismiss}
      onDismissError={chat.clearError}
      userActions={userActions}
      sendKeyMode={sendKeyMode}
      avatar={avatar}
      agentName={agentName}
      onLoadPrevious={loadPrevious}
      scrollRef={scrollRef}
      onScroll={onScroll}
      pinned={pinned}
      onJumpToLatest={onJumpToLatest}
      assistantFooter={chat.thread ? assistantFooter : undefined}
      renderProbe={renderProbe}
      resultBusy={resultBusy}
      onExpandResult={chat.expandTaskResult}
      dmActivity={companyId ? <DmActivityStripView summary={dmSummary} onOpen={() => openDm()} /> : undefined}
      dms={dms.mails}
      agentId={agentId}
      dmThreadStartedAt={dmThreadStartedAt}
      onOpenDm={openDm}
      composer={
        <IsolatedChatComposer
          ref={composerRef}
          state={chat.state}
          sendKeyMode={sendKeyMode}
          registry={assistantWidgetRegistry}
          onSend={onSendDraft}
          onSteer={onSteerDraft}
          onStop={onStop}
          modelPicker={modelPicker}
          contextChip={context}
          onRemoveContext={onRemoveContext}
        />
      }
      chatMenu={
        <AgentChatMenu
          agentUrlKey={linkKey}
          runOpen={chat.state.status !== 'idle'}
          observationalMemory={observationalMemory}
          pendingCard={pendingCardDescription(parkedNow)}
          onClear={async () => {
            // Slice B: a run parked on a card would stay on the old thread and refuse new messages;
            // stop it first (the confirm says so) so nothing is left waiting where it cannot be answered.
            if (parkedNow) {
              const stopped = await chat.abort();
              if (stopped && !stopped.ok) return { ok: false as const, error: 'Could not stop the waiting card' };
            }
            // The server pins the new thread as active and moves the AgentController session (and so
            // Observational Memory) onto it.
            const r = await clearAgentChat(agentId);
            if (r.ok) {
              composerRef.current?.clear();
              setContext(null);
              if (r.observationalMemory) setClearedOm(r.observationalMemory);
              setClearedThreadId(r.threadId);
            }
            return r;
          }}
        />
      }
      />
      {dmConversations.length > 0 ? (
        <DmConversationModal
          key={`dm-modal-${dmModal.seq}`}
          open={dmModal.open}
          onOpenChange={(open) => setDmModal((s) => (s.open === open ? s : { ...s, open }))}
          agentId={agentId}
          mails={dms.mails}
          error={dms.error}
          focus={dmModal.peerId || dmModal.messageId ? { peerId: dmModal.peerId, messageId: dmModal.messageId } : null}
        />
      ) : null}
    </>
  );
}
