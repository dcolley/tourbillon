# 374 — Mastra 1.81 background tasks vs the concierge signal bridge

Spike only. Base `b5ca128`. This branch is a write-up and a throwaway proof. It is not the #369 implementation, and it is not a change to chat, the signal bridge, or Company Computer.

**Recommendation: don't.** On `@mastra/core` 1.81.0, native background tasks do not replace the concierge signal bridge and do not let us delete any of it. The current docs at <https://mastra.ai/docs/harness/background-tasks> describe behaviour that is not in the package we ship.

## What 1.81.0 actually contains

`packages/mastra/package.json` pins `@mastra/core` 1.81.0. A search of that installed package finds no `notifyAgentOnFinish` and no `wokenRunsEndAfterTurn`. Those names are in later docs and in the 1.82 release notes. This spike does not claim anything about 1.82 or later. A later core would need its own spike.

What 1.81 does have, and what this proof exercised:

- Tool `background` config (`enabled`, `defaultDisposition`, `timeoutMs`, `maxRetries`, `waitTimeoutMs`, `onComplete` / `onFailed`) and `untilIdle`, which keeps the dispatching stream open until deferred tasks settle.
- `backgroundTaskManager.enqueue` for a non-agent executor. `TaskPayload` has `runId`, `toolName`, `toolCallId`, `args`, `agentId`, optional `threadId` / `resourceId` / `timeoutMs` / `maxRetries` / `metadata`. It has no `requestContext`.
- `perOwnerConcurrency`, which overrides `perAgentConcurrency` for that owner key and still counts toward `globalConcurrency`.
- Suspend / resume via `ctx.agent.suspend` and `ctx.agent.resumeData` (`createTool` moves `suspend` off the top-level context). `ResumeOptions` is `{ onNoSlot?: 'throw' | 'queue' }` only.
- On completion, the result is written onto the tool-call message if that run's save scope is still alive, and a notification is sent on the **origin run** if that run still has a notifier. After the stream has ended, the proof recorded no further model step.

`getMastraInstance()` does not enable background tasks. Turning them on calls `PostgresStore.init()`, which creates the Mastra storage tables. See the migration flag below.

## Derek's five mechanisms on this tree

All five execute. They are independent. This spike did not replay the 28 Nov transcript, so it does not pick one of them as the cause of that session. Together they account for a status-only "task done" line, no stored result, and a concierge turn that cannot read chat tasks.

Evidence is `spikes/374-mastra-background-tasks/current-bridge.test.ts`, run by `./spikes/374-mastra-background-tasks/run.sh` (6 tests, 6 passed).

| Mechanism | What the proof observed |
|---|---|
| Tool-path persist | `handleTaskProgressEvent` wake flags, in order: `started` false, tool `done` false, tool `waiting_on_user` false, runner `done` true, runner `waiting_on_user` true, runner `failed` true, runner `needs_review` true. |
| Empty-detail done collapse | `taskRunSettleProgressEvent` with notes `RESULT_SUMMARY: five lines about ai` emits `stage: done` and `detail: undefined`. `taskProgressSignalPayload` is `Background task done: "Search AI news".` even when a detail string is passed in. `isSubstantiveRunnerReply` is false, so the MUST-7 `:reply:` claim does not apply. The claim key equals the tool-sourced done key. A `waiting_on_user` event with detail stays substantive, keeps its own claim key, and the payload includes the question. |
| Dropped `streamed.output.text` | `raceStreamWithAbort` awaits the text, then returns `{ runId: 'unknown' }`. `onStreamResult` saw `run-text`. The returned object has no `text` field and does not contain the model sentence. |
| `WakeResult` has no output | The interface is `runId`, `status: 'succeeded' \| 'failed' \| 'skipped'`, optional `errorText`. The success return in `wake-runner.ts` is `{ runId, status: 'succeeded' }`. The runner activity note is `null` when settle is `done`, and `result.errorText` otherwise. |
| Empty `requestContext` on the bridge wake | `queueConciergeSignal` calls `session.queueSignal` with one argument. Against Postgres, that wake's `listMyTasks` returned `{ error: 'missing_scope', message: 'Chat-task tools need the chat request context (agentId + companyId). Nothing was read or written.' }` with `agentId` and `companyId` null. The same session, woken with an explicit `requestContext`, returned a real empty list and `agentId: a-spike`. |

The status-only line is produced by the done payload and the empty detail on their own. A missing concierge reply is what the tool-path wake flag does, and it is also what a runner wake does when the signal carries no result and the tools then return `missing_scope`. The dropped stream text and the output-less `WakeResult` are why neither path has a result to show.

## The four proofs

Raw output: `spikes/374-mastra-background-tasks/proof-output.json`, from `mastra-181-proof.test.ts` against local Postgres (`tourbillon_spike`, Mastra schema `spike374`). `@mastra/core` 1.81.0. The proof walks that package in-process (1,597 files; no external search binary). `notifyAgentOnFinish` and `wokenRunsEndAfterTurn` are absent. `TaskPayload` is present, so a walk that reads nothing fails the test. `resumeOptions` is `["onNoSlot"]`. The owner-cap snapshot polls until the two enqueued tasks are `running` and `pending`, up to 8 seconds, instead of one fixed delay.

### 1. Done result and one reply on an idle chat — not met

Idle shape (stream ends while the task is still held, then the task is released):

- `streamAtHoldBoundary`: `ended`
- Model steps at the boundary and after release: `tool:runTask` then `text:Started the task.` The two follow-up script steps were still unused.
- Recalled texts: the user prompt and `Started the task.`
- `hasResult: true` — the string `RESULT_SUMMARY` is on the existing assistant message (the tool result was written onto the thread).

So the result can land on the tool call after the stream has ended, and no follow-up model turn runs. There is no `notifyAgentOnFinish` in this package to start one.

`untilIdle` while the stream stays open is a different shape. It did all of the following:

- Chunks included `background-task-completed`, then a second tool call (`probeScope`) and a second text delta.
- Recalled texts: `Started the task.` and `Reply once: RESULT_SUMMARY is on the thread.` That is two assistant sentences, not one notice.
- `listMyTasks` on that continuation returned `{ summary: "No open tasks.", count: 0, open: 0, tasks: [] }` with `agentId: a-spike` and `companyId: c-spike`. It did not return `missing_scope`.

Run Task finishes in the scheduler after the chat stream has ended. That is the idle shape, which posted the acknowledgement and no result reply.

### 2. Needs-input suspend / resume, and a stale 409 — suspend works; 409 does not exist here

- `ctx.agent.suspend({ question: 'Which environment, prod or staging?' })` stored that payload. `suspendPayload.question` matches.
- Recalled thread JSON has the question and `suspendedTools` (`hasQuestion: true`, `hasSuspendedTools: true`).
- Resume data `{ answer: 'prod' }` ran the tool again (`resumeSeen: true`) with the same `agentId` / `companyId`. The task completed with `{ continued: true, answer: { answer: 'prod' } }`, and that answer is in the thread JSON (`hasResumeAnswer: true`).
- `resume()` was called with `{ suspendedAt: new Date(0) }`. It did not throw. The method returns the task row from before the resume is dispatched (`statusAfterStaleCall: "suspended"`, `suspendedAtUnchanged: true`), and the task then completed. The stale timestamp was not a fence.
- A second `resume()` threw `Cannot resume task in status 'completed' (expected 'suspended')` with `statusCode: null`.

`ResumeOptions` in 1.81 is only `onNoSlot`. There is no public suspended-at argument and no HTTP 409 in `@mastra/core`. The 409 described in later docs belongs to a Mastra HTTP route this app does not ship.

The script log recorded one extra `unscripted` model call during the still-open stream, after the sentence `I need a decision before I can continue.` That sentence is not among the recalled text parts. Resume after the stream ended added no further model step. The question and the answer live on the tool call. They are not one compact needs-input notice plus a later answer notice.

### 3. Failed short notice with no secrets — the sentence is short; the stored record is not

`untilIdle` on a tool that throws `provider rejected token=sk-spike374-fixture-token` (a fixture, not a credential):

- Model steps: the tool, `Started the task.`, then `The task failed. I can retry it. No credentials in this notice.`
- `textsHaveSecret: false`
- `jsonHasSecret: true` — the token is inside the persisted message JSON (the tool error).
- `mastra_background_tasks` error `message` and `stack` both contain the token (`messageHasSecret: true`, `stackHasSecret: true`).
- `onTaskFailed` fired once.

The assistant sentence can be written without the token. The default failure record still stores it, in the thread and on the task row. That does not meet "no secrets". `maxRetries: 0` ended the task as Mastra status `failed`.

### 4. `requestContext` so task tools do not return `missing_scope` — only when the caller passes it, or the stream is still open

| Wake | `listMyTasks` |
|---|---|
| `Session.queueSignal` with no `requestContext` (what `queueConciergeSignal` does) | `missing_scope`, `agentId` null, `companyId` null |
| Same session, `requestContext` set to `agentId` + `companyId` | `{ summary: "No open tasks.", count: 0, tasks: [] }`, `agentId: a-spike` |
| `untilIdle` continuation of a background tool | same real list, `agentId: a-spike`, `companyId: c-spike` |

A woken turn on 1.81 can receive `requestContext` when the caller passes it. The bridge does not pass it. An idle background-task completion does not start a turn at all.

On every one of these turns, `extractToolRuntimeContext` reported `threadId: null`. Mastra's thread id is on `ctx.agent.threadId`. The `missing_scope` check only requires `agentId` and `companyId`, so `listMyTasks` succeeded whenever those two were present. Our chat `threadId` was still absent.

## Option (a) and option (b)

Company caps and the attempt budget stay where they are. The proof does not route chat tasks through Mastra's counters.

**`(a)` concierge calls a background-eligible `runTask`.** This is the proof above. The tool sees the dispatching turn's `requestContext`. Concurrency is Mastra `globalConcurrency` / `perAgentConcurrency` (defaults 10 and 5 in the types; the proof set 8 and 2). That counter is not `companies.settings.taskRunner` and not the shared heartbeat slot budget (`TASK_RUNNER_MAX_CONCURRENT_RUNS`, default 2, implemented as free slots against `heartbeat_runs`). `maxRetries` is not our attempt budget: with `maxRetries: 0` the task ended `failed`, while `taskRunSettleStatus({ status: 'failed' }, 1, 2)` returns `pending` (re-queue until the budget is spent, then `waiting_on_user`). `untilIdle` adds a second assistant text. After the stream ends there is no follow-up turn.

**`(b)` the task runner calls `enqueue` with a namespaced owner.** The proof set `perOwnerConcurrency: { 'task-runner:company-spike': 1 }`. After both enqueues, owner statuses were `running` and `pending`. `resolveTaskRunnerSettings(null).maxConcurrentTasks` is 2, so Mastra's owner cap is a different number from the company default. `enqueueHasRequestContext` is false: the payload type has no such field. A namespaced `agentId` is not the concierge, so the concierge stream and `untilIdle` do not observe the task. Keeping our caps means keeping the poller, the claim, and the attempt budget in front of `enqueue`. That leaves the bridge in place.

Cancel stays silent on the path we care about. `onTaskCancelled` fired once. `stepsGrewAfterCancel` is 0. Recalled texts are the user prompt and `Started the task.`

One notice per transition stays a property of our claim keys. `untilIdle` produced two assistant texts for done and for failure (the acknowledgement, then the later sentence).

## Comparison with #369

#369 (nullable `chat_tasks.result`, plus the existing bridge) is still the plan that matches the product rules:

- The done line is title-only because `taskProgressSignalPayload` hard-codes `Background task done: "${title}".` and `taskRunSettleProgressEvent` emits `done` with no detail. Background tasks do not run that code.
- `listMyTasks` reads `chat_tasks`. In the `untilIdle` probe it returned "No open tasks." while the background task's result sat on the Mastra tool call and in `mastra_background_tasks.result`. Adopting background tasks does not give `listMyTasks` a result.
- Tools on a signal-woken turn work when `queueSignal` is called with a `requestContext`. `queueConciergeSignal` currently passes one argument. That is a small bridge change under #369. It is not a reason to switch runners.
- One compact notice per transition, a short failed notice, and a raw error behind a toggle are bridge and UI behaviour. 1.81 stores the raw error, including the fixture token, in the thread JSON and on the task row.

Lines that could be removed if we adopted 1.81 background tasks as the chat-task path: **none.** These stay:

- `packages/mastra/src/concierge-signal.ts`
- `apps/web/lib/assistant/task-progress-signals.ts`
- `apps/web/lib/assistant/task-progress-bridge.ts`
- the scheduler task runner (claim, `settings.taskRunner`, `TASK_RUNNER_MAX_CONCURRENT_RUNS`, attempt budget, `chat_tasks`)

This branch does not edit `agent-chat.tsx`, `chat-state.ts`, `thread-history.ts`, or `concierge-signal.ts`. The proof imports the real modules. Company Computer stays off: the throwaway database applied existing migrations through `0025` so `listMyTasks` could query, and the proof created no seat and enabled no computer toolset.

## Migration flag

**Yes. Adopting background tasks requires a schema change, and this branch does not write it.**

`PostgresStore.init()` on schema `spike374` created the Mastra storage set, including `mastra_background_tasks`, `mastra_messages`, `mastra_threads`, `mastra_memory_run_fences`, `mastra_notifications`, and the other `mastra_*` tables listed in `proof-output.json`. Tourbillon's Mastra store today does not enable background tasks. Turning them on would create those tables in the store's schema. That is Mastra's `init()`, not a Tourbillon Drizzle migration. Do not add one in order to adopt this.

**Separately, #369's nullable `chat_tasks.result` is still a Tourbillon migration if `listMyTasks` must return the runner output.** Background-task storage does not add that column. This branch does not write that migration either.

## Re-run

```bash
# local Postgres, database tourbillon_spike, user spike
# DATABASE_URL defaults to postgresql://spike:spike@127.0.0.1:5432/tourbillon_spike
./spikes/374-mastra-background-tasks/run.sh
```

The runner uses `node --test` via the workspace `tsx` loader. It applies pending Tourbillon SQL on that database if `public.companies` is missing, then initialises a Mastra store in schema `spike374`. Redis is not required; the scheduler imports quit their clients in `after()`.
