import { check, index, integer, boolean, pgTable, text, timestamp } from 'drizzle-orm/pg-core';
import { sql } from 'drizzle-orm';
import { companies } from './companies';
import { agents } from './agents';
import { createId } from '../utils';

/**
 * TASK-1: the Assistant's private, per-agent chat task list (one list per company + agent).
 *
 * Not company issues: no assignees, no board visibility, no control plane. It lives behind
 * the dashboard-chat AgentController only (chat-task-tools in packages/mastra) and is keyed by
 * (company_id, agent_id) — the same scope as `assistant_active_threads` — so Clear chat
 * (which pins a new Mastra thread) never drops the open tasks. `source_thread_id` is audit
 * only: the Mastra thread the item was created in (no FK — Mastra owns that table).
 *
 * TASK-AUDIT (#258) — documented lifecycle vs product (pending → queued → running → error/done):
 * the STORED status machine below is intentionally NOT renamed (open `listMyTasks` / chat widgets
 * depend on the words). The product lifecycle is carried by `activity_log` rows
 * (entity_type 'chat_task'), one per transition, written by `recordChatTaskActivity`
 * (see `chat-task-activity.ts` for the full action map):
 *
 *   pending (enqueued via addMyTask)                 → product "queued"   chat_task.created
 *   runner claim (pending → in_progress)             → product "queued"   chat_task.queued
 *   Run Task wake fires                              → product "running"  chat_task.started
 *   settle succeeded (in_progress → done)            → product "done"     chat_task.done
 *   settle failed, attempts left (→ pending re-queue)→ product "error"    chat_task.error
 *   settle failed, exhausted (→ waiting_on_user)     → product "error"    chat_task.parked
 */
export const CHAT_TASK_STATUSES = ['pending', 'in_progress', 'waiting_on_user', 'done', 'cancelled'] as const;

export type ChatTaskStatus = (typeof CHAT_TASK_STATUSES)[number];

/** Open = neither done nor cancelled. This is what `listMyTasks` returns by default. */
export const CHAT_TASK_OPEN_STATUSES = ['pending', 'in_progress', 'waiting_on_user'] as const;

export const chatTasks = pgTable(
  'chat_tasks',
  {
    id: text('id').primaryKey().$defaultFn(createId),
    companyId: text('company_id')
      .notNull()
      .references(() => companies.id, { onDelete: 'cascade' }),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    notes: text('notes'),
    /**
     * PTTP-4 (#369): the task's final output, written when a Run Task (or completeMyTask)
     * finishes successfully. Nullable — existing rows stay null; there is no backfill.
     */
    result: text('result'),
    status: text('status').$type<ChatTaskStatus>().notNull().default('pending'),
    /** Manual ordering within one agent's list (lower = earlier). */
    position: integer('position').notNull().default(0),
    /**
     * TASK-RUNNER: paused items SKIP the task-runner enqueue — the concierge (or the human via
     * the widget) parked this to-do; the runner must not auto-start a Run Task for it.
     */
    paused: boolean('paused').notNull().default(false),
    /**
     * TASK-RUNNER: Run Task runs claimed for this task (attempt budget; failures re-queue to
     * `pending` until exhausted, then park to `waiting_on_user`).
     */
    runnerAttempts: integer('runner_attempts').notNull().default(0),
    /** TASK-RUNNER: heartbeat_runs.id of the last Run Task claimed for this task (audit + kill link). */
    runnerLastRunId: text('runner_last_run_id'),
    /**
     * The board (human) user who asked for this in chat, best-effort (Derek, 26 Oct): stamped
     * from the chat request's session user when one is resolvable, overridable via updateMyTask.
     * No FK — identity resolution is interim until real login (#107); may name a non-user (e.g.
     * "Bob") once the human says "that one's Bob's". Interested parties live in `notes`, not here.
     */
    requestedByUserId: text('requested_by_user_id'),
    requestedByDisplayName: text('requested_by_display_name'),
    /** The Mastra thread the item was created in (audit only, may point at a retired thread). */
    sourceThreadId: text('source_thread_id'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (table) => [
    index('chat_tasks_company_agent_status_idx').on(table.companyId, table.agentId, table.status),
    check(
      'chat_tasks_status_check',
      sql`${table.status} in ('pending', 'in_progress', 'waiting_on_user', 'done', 'cancelled')`,
    ),
  ],
);

export type ChatTask = typeof chatTasks.$inferSelect;
export type NewChatTask = typeof chatTasks.$inferInsert;
