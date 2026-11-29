/**
 * SPIKE #374 only. Throwaway proof against PostgreSQL of what @mastra/core 1.81.0
 * background tasks actually do. Not the #369 implementation. Does not edit
 * agent-chat.tsx, chat-state.ts, thread-history.ts, or concierge-signal.ts.
 *
 * Run via spikes/374-mastra-background-tasks/run.sh.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Agent } from '@mastra/core/agent';
import { AgentController } from '@mastra/core/agent-controller';
import { Mastra } from '@mastra/core';
import { RequestContext } from '@mastra/core/request-context';
import { MastraLanguageModelV2Mock, simulateReadableStream } from '@mastra/core/test-utils/llm-mock';
import { createTool } from '@mastra/core/tools';
import { Memory } from '@mastra/memory';
import { PostgresStore } from '@mastra/pg';
import { z } from 'zod';
import { extractToolRuntimeContext } from '@tourbillon/mastra/tools-api-client';
import { resolveTaskRunnerSettings } from '@tourbillon/shared';
import { taskRunSettleStatus } from '../../packages/scheduler/src/task-runner.ts';
import { listMyTasksTool } from '../../packages/mastra/src/tools/chat-task-tools.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '../..');
const DATABASE_URL = process.env.DATABASE_URL ?? 'postgresql://spike:spike@127.0.0.1:5432/tourbillon_spike';
const SECRET = 'sk-spike374-fixture-token';
const usage = { inputTokens: 1, outputTokens: 1, totalTokens: 2 };

type Step = { kind: 'text'; text: string } | { kind: 'tool'; name: string; input: string };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Read the installed package in-process. Skips nested node_modules directories, not the package root. */
function scanPackage(root: string, needles: string[]): { filesRead: number; hits: Record<string, boolean> } {
  const hits: Record<string, boolean> = Object.fromEntries(needles.map((needle) => [needle, false]));
  let filesRead = 0;
  const stack = [root];
  while (stack.length > 0) {
    const dir = stack.pop();
    if (!dir) break;
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules') continue;
      const file = path.join(dir, name);
      const info = statSync(file);
      if (info.isDirectory()) {
        stack.push(file);
        continue;
      }
      if (!/\.(?:js|mjs|cjs|ts)$/.test(name) && !name.endsWith('.d.ts')) continue;
      filesRead += 1;
      const text = readFileSync(file, 'utf8');
      for (const needle of needles) {
        if (!hits[needle] && text.includes(needle)) hits[needle] = true;
      }
    }
  }
  return { filesRead, hits };
}

function textChunks(text: string) {
  return [
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 't1' },
    { type: 'text-delta', id: 't1', delta: text },
    { type: 'text-end', id: 't1' },
    { type: 'finish', finishReason: 'stop', usage },
  ];
}

function toolChunks(id: string, name: string, input: string) {
  return [
    { type: 'stream-start', warnings: [] },
    { type: 'tool-input-start', id, toolName: name },
    { type: 'tool-input-delta', id, delta: input },
    { type: 'tool-input-end', id },
    { type: 'tool-call', toolCallId: id, toolName: name, input },
    { type: 'finish', finishReason: 'tool-calls', usage },
  ];
}

function scriptedModel(steps: Step[], log: string[]) {
  let n = 0;
  const take = () => {
    n += 1;
    const step = steps.shift();
    if (!step) {
      log.push('unscripted');
      return textChunks('(unscripted model turn)');
    }
    log.push(step.kind === 'text' ? `text:${step.text}` : `tool:${step.name}:${step.input}`);
    if (step.kind === 'text') return textChunks(step.text);
    return toolChunks(`call-${n}`, step.name, step.input);
  };
  return new MastraLanguageModelV2Mock({
    doStream: async () => ({
      stream: simulateReadableStream({ chunks: take() }),
      rawCall: { rawPrompt: null, rawSettings: {} },
    }),
    doGenerate: async () => ({
      content: [{ type: 'text', text: 'spike-title' }],
      finishReason: 'stop',
      usage,
      warnings: [],
      request: {},
      response: { headers: {} },
      stream: simulateReadableStream({ chunks: textChunks('spike-title') }),
    }),
  });
}

function scopeOf(requestContext: unknown) {
  const ctx = extractToolRuntimeContext(requestContext);
  return { agentId: ctx.agentId ?? null, companyId: ctx.companyId ?? null, threadId: ctx.threadId ?? null };
}

function summarizeMessages(messages: unknown[]) {
  const json = JSON.stringify(messages);
  const roles = messages.map((m) => (m as { role?: string }).role ?? '?');
  const texts: string[] = [];
  const walk = (value: unknown) => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    const rec = value as Record<string, unknown>;
    if (typeof rec.text === 'string') texts.push(rec.text);
    if (typeof rec.contents === 'string') texts.push(rec.contents);
    for (const v of Object.values(rec)) walk(v);
  };
  walk(messages);
  return {
    count: messages.length,
    roles,
    texts,
    textsHaveSecret: texts.some((t) => t.includes(SECRET)),
    jsonHasSecret: json.includes(SECRET),
    hasSecret: json.includes(SECRET),
    hasResult: json.includes('RESULT_SUMMARY'),
    hasQuestion: json.includes('Which environment'),
    hasResumeAnswer: json.includes('"answer":"prod"') || json.includes('answer":"prod'),
    hasMissingScope: json.includes('missing_scope'),
    hasSuspendedTools: json.includes('suspendedTools'),
  };
}

async function recall(memory: Memory, threadId: string, resourceId: string) {
  const out = await memory.recall({
    threadId,
    resourceId,
    perPage: 100,
    page: 0,
    hideSignals: false,
  });
  return summarizeMessages(out.messages ?? []);
}

function psql(sql: string) {
  execFileSync('psql', ['-h', '127.0.0.1', '-U', 'spike', '-d', 'tourbillon_spike', '-v', 'ON_ERROR_STOP=1', '-c', sql], {
    env: { ...process.env, PGPASSWORD: 'spike', PGHOST: '127.0.0.1' },
    stdio: 'pipe',
  });
}

function applyTourbillonMigrations() {
  const exists = execFileSync(
    'psql',
    ['-h', '127.0.0.1', '-U', 'spike', '-d', 'tourbillon_spike', '-tAc', "select to_regclass('public.companies')"],
    { env: { ...process.env, PGPASSWORD: 'spike' }, encoding: 'utf8' },
  ).trim();
  if (exists === 'companies') return;
  const dir = path.join(repo, 'packages/db/src/migrations');
  for (let i = 0; i <= 25; i += 1) {
    const tag = String(i).padStart(4, '0');
    const match = execFileSync('bash', ['-lc', `ls ${dir}/${tag}_*.sql`], { encoding: 'utf8' }).trim().split('\n')[0];
    if (!match) throw new Error(`missing migration ${tag}`);
    execFileSync('psql', ['-h', '127.0.0.1', '-U', 'spike', '-d', 'tourbillon_spike', '-v', 'ON_ERROR_STOP=1', '-f', match], {
      env: { ...process.env, PGPASSWORD: 'spike' },
      stdio: 'pipe',
    });
  }
}

test('Mastra 1.81 background tasks against Postgres', async () => {
  const evidence: Record<string, unknown> = {
    coreVersion: '1.81.0',
    databaseUrlHost: '127.0.0.1/tourbillon_spike',
    notifyAgentOnFinishInPackage: false,
  };
  const outFile = path.join(here, 'proof-output.json');
  let store: PostgresStore | undefined;
  let mastra: Mastra | undefined;
  try {
    applyTourbillonMigrations();
    psql(`
      insert into companies (id, name, slug, issue_prefix)
      values ('c-spike', 'Spike', 'spike-374', 'SPK')
      on conflict (id) do nothing;
      insert into agents (id, company_id, name, role, title, url_key)
      values ('a-spike', 'c-spike', 'Concierge', 'ceo', 'Concierge', 'concierge')
      on conflict (id) do nothing;
    `);

    store = new PostgresStore({
      id: 'spike-374',
      connectionString: DATABASE_URL,
      schemaName: 'spike374',
    });
    await store.init();
    await store.pool.query('truncate table spike374.mastra_background_tasks').catch(() => undefined);

    const hooks = { complete: 0, failed: 0, cancelled: 0 };
    mastra = new Mastra({
      logger: false,
      storage: store,
      backgroundTasks: {
        enabled: true,
        globalConcurrency: 8,
        perAgentConcurrency: 2,
        perOwnerConcurrency: { 'task-runner:company-spike': 1 },
        waitTimeoutMs: 0,
        defaultTimeoutMs: 20_000,
        recoverStaleTasksOnStart: false,
        onTaskComplete: () => {
          hooks.complete += 1;
        },
        onTaskFailed: () => {
          hooks.failed += 1;
        },
        onTaskCancelled: () => {
          hooks.cancelled += 1;
        },
      },
    });

    const stamp = Date.now().toString(36);
    const executions: Array<Record<string, unknown>> = [];
    const probes: Array<Record<string, unknown>> = [];
    let hold: Promise<void> = Promise.resolve();
    let releaseHold: (() => void) | undefined;

    const runTask = createTool({
      id: 'runTask',
      description: 'Run one background chat task',
      inputSchema: z.object({ mode: z.enum(['hold', 'soon', 'fail', 'ask']) }),
      suspendSchema: z.object({ question: z.string() }),
      resumeSchema: z.object({ answer: z.string() }).passthrough(),
      background: { enabled: true, defaultDisposition: 'deferred', waitTimeoutMs: 0, maxRetries: 0 },
      execute: async (input, ctx) => {
        const scope = scopeOf(ctx.requestContext);
        const agentCtx = ctx.agent as { suspend?: (data: unknown) => Promise<void>; resumeData?: unknown } | undefined;
        const suspend = agentCtx?.suspend ?? ctx.suspend;
        const resumeData = agentCtx?.resumeData ?? ctx.resumeData;
        executions.push({
          mode: input.mode,
          ...scope,
          resumeSeen: resumeData !== undefined,
          suspendFn: typeof suspend,
          contextKeys: Object.keys(ctx),
          agentKeys: agentCtx ? Object.keys(agentCtx) : [],
        });
        if (input.mode === 'fail') {
          throw new Error(`provider rejected token=${SECRET}`);
        }
        if (input.mode === 'ask') {
          if (resumeData === undefined) {
            if (typeof suspend !== 'function') {
              throw new Error(`suspend missing; context keys=${Object.keys(ctx).join(',')}`);
            }
            await suspend({ question: 'Which environment, prod or staging?' });
            return { suspended: true };
          }
          return { continued: true, answer: resumeData };
        }
        if (input.mode === 'hold') await hold;
        else await sleep(300);
        return { summary: 'RESULT_SUMMARY: five lines about ai' };
      },
    });

    const probeScope = createTool({
      id: 'probeScope',
      description: 'Read chat-task scope from this turn',
      inputSchema: z.object({}),
      execute: async (_input, ctx) => {
        let toolResult: unknown;
        let threw: string | undefined;
        try {
          toolResult = await listMyTasksTool.execute(
            { includeClosed: false },
            { requestContext: ctx.requestContext },
          );
        } catch (err) {
          threw = err instanceof Error ? err.message : String(err);
        }
        const row = { ...scopeOf(ctx.requestContext), toolResult, threw: threw ?? null };
        probes.push(row);
        return toolResult ?? { error: 'threw', message: threw ?? 'unknown' };
      },
    });

    function makeAgent(id: string, model: ReturnType<typeof scriptedModel>, memory: Memory) {
      const agent = new Agent({
        id,
        name: id,
        instructions: 'Spike concierge. Report background task results once. Never repeat secrets.',
        model,
        tools: { runTask, probeScope },
        memory,
        backgroundTasks: { tools: { runTask: { enabled: true, defaultDisposition: 'deferred' } } },
      });
      mastra!.addAgent(agent, id);
      return agent;
    }

    async function runStream(opts: {
      id: string;
      prompt: string;
      steps: Step[];
      untilIdle?: boolean;
      resourceId: string;
      threadId: string;
    }) {
      const log: string[] = [];
      const memory = new Memory({
        storage: store!,
        options: { lastMessages: 40, semanticRecall: false },
      });
      const model = scriptedModel(opts.steps, log);
      const agent = makeAgent(opts.id, model, memory);
      const requestContext = new RequestContext();
      requestContext.set('agentId', 'a-spike');
      requestContext.set('companyId', 'c-spike');
      const stream = await agent.stream(opts.prompt, {
        maxSteps: 6,
        requestContext,
        memory: { thread: opts.threadId, resource: opts.resourceId },
        ...(opts.untilIdle ? { untilIdle: { maxIdleMs: 15_000 } } : {}),
      } as never);
      let ended = false;
      const chunkTypes: string[] = [];
      const taskIds: string[] = [];
      const consumer = (async () => {
        for await (const chunk of stream.fullStream as AsyncIterable<{ type?: string; payload?: { taskId?: string } }>) {
          if (chunk?.type) chunkTypes.push(chunk.type);
          const id = chunk?.payload?.taskId;
          if (typeof id === 'string') taskIds.push(id);
        }
        ended = true;
      })();
      return { log, memory, consumer, chunkTypes, taskIds, ended: () => ended, requestContext };
    }

    // --- idle done: stream ends, then the held task finishes ---
    {
      let release: () => void = () => undefined;
      hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      releaseHold = release;
      const steps: Step[] = [
        { kind: 'tool', name: 'runTask', input: '{"mode":"hold"}' },
        { kind: 'text', text: 'Started the task.' },
        { kind: 'tool', name: 'probeScope', input: '{}' },
        { kind: 'text', text: 'Reply once: the task result is in.' },
      ];
      const run = await runStream({
        id: 'idle-agent',
        prompt: 'Summarize AI news in a task and post the result here.',
        steps,
        resourceId: `res-idle-${stamp}`,
        threadId: `thread-idle-${stamp}`,
      });
      const idleWait = await Promise.race([
        run.consumer.then(() => 'ended' as const),
        sleep(8_000).then(() => 'still-open' as const),
      ]);
      const callsAtBoundary = run.log.length;
      const stepsLeftAtBoundary = steps.length;
      release();
      await Promise.race([run.consumer, sleep(12_000)]);
      await sleep(1_500);
      evidence.idleDone = {
        streamAtHoldBoundary: idleWait,
        modelStepsAtBoundary: callsAtBoundary,
        scriptedStepsLeftAtBoundary: stepsLeftAtBoundary,
        modelStepsAfterRelease: run.log.slice(),
        transcript: await recall(run.memory, `thread-idle-${stamp}`, `res-idle-${stamp}`),
        executeScopes: executions.filter((e) => e.mode === 'hold'),
      };
    }

    // --- untilIdle done: result on the thread and one reply, probe listMyTasks ---
    {
      probes.length = 0;
      const steps: Step[] = [
        { kind: 'tool', name: 'runTask', input: '{"mode":"soon"}' },
        { kind: 'text', text: 'Started the task.' },
        { kind: 'tool', name: 'probeScope', input: '{}' },
        { kind: 'text', text: 'Reply once: RESULT_SUMMARY is on the thread.' },
      ];
      const before = hooks.complete;
      const run = await runStream({
        id: 'until-agent',
        prompt: 'Summarize AI news in a task and post the result here.',
        steps,
        untilIdle: true,
        resourceId: `res-until-${stamp}`,
        threadId: `thread-until-${stamp}`,
      });
      const which = await Promise.race([
        run.consumer.then(() => 'ended' as const),
        sleep(20_000).then(() => 'timeout' as const),
      ]);
      evidence.untilIdleDone = {
        stream: which,
        modelSteps: run.log.slice(),
        unusedScript: steps.slice(),
        completeHooks: hooks.complete - before,
        probes: probes.slice(),
        transcript: await recall(run.memory, `thread-until-${stamp}`, `res-until-${stamp}`),
        executeScopes: executions.filter((e) => e.mode === 'soon'),
        chunkTypes: run.chunkTypes.filter((t) => t.startsWith('background-task') || t === 'text-delta' || t === 'tool-call'),
      };
    }

    // --- failed: one short model notice, secret location ---
    {
      const steps: Step[] = [
        { kind: 'tool', name: 'runTask', input: '{"mode":"fail"}' },
        { kind: 'text', text: 'Started the task.' },
        { kind: 'text', text: 'The task failed. I can retry it. No credentials in this notice.' },
      ];
      const before = hooks.failed;
      const run = await runStream({
        id: 'fail-agent',
        prompt: 'Run the failing task.',
        steps,
        untilIdle: true,
        resourceId: `res-fail-${stamp}`,
        threadId: `thread-fail-${stamp}`,
      });
      const which = await Promise.race([
        run.consumer.then(() => 'ended' as const),
        sleep(15_000).then(() => 'timeout' as const),
      ]);
      const tasks = await mastra.backgroundTaskManager?.listTasks({ agentId: 'fail-agent' });
      const errors = (tasks?.tasks ?? []).map((t) => ({
        status: t.status,
        message: t.error?.message ?? null,
        messageHasSecret: (t.error?.message ?? '').includes(SECRET),
        stackHasSecret: (t.error?.stack ?? '').includes(SECRET),
      }));
      evidence.failed = {
        stream: which,
        modelSteps: run.log.slice(),
        unusedScript: steps.slice(),
        failedHooks: hooks.failed - before,
        taskErrors: errors,
        transcript: await recall(run.memory, `thread-fail-${stamp}`, `res-fail-${stamp}`),
      };
    }

    // --- needs-input suspend / resume / stale token ---
    {
      const steps: Step[] = [
        { kind: 'tool', name: 'runTask', input: '{"mode":"ask"}' },
        { kind: 'text', text: 'I need a decision before I can continue.' },
      ];
      const run = await runStream({
        id: 'ask-agent',
        prompt: 'Ask which environment.',
        steps,
        untilIdle: true,
        resourceId: `res-ask-${stamp}`,
        threadId: `thread-ask-${stamp}`,
      });
      const which = await Promise.race([
        run.consumer.then(() => 'ended' as const),
        sleep(15_000).then(() => 'timeout' as const),
      ]);
      const listed = await mastra.backgroundTaskManager?.listTasks({ agentId: 'ask-agent', status: 'suspended' });
      const task = listed?.tasks?.[0];
      let stale: Record<string, unknown> = { skipped: !task };
      let resumed: Record<string, unknown> = {};
      if (task) {
        try {
          const staleTask = await mastra.backgroundTaskManager!.resume(
            task.id,
            { answer: 'prod' },
            { suspendedAt: new Date(0) } as never,
          );
          stale = {
            threw: false,
            statusAfterStaleCall: staleTask.status,
            suspendedAtUnchanged: String(staleTask.suspendedAt ?? '') === String(task.suspendedAt ?? ''),
          };
        } catch (err) {
          stale = {
            threw: true,
            name: err instanceof Error ? err.name : 'Error',
            message: err instanceof Error ? err.message : String(err),
            statusCode: (err as { statusCode?: unknown }).statusCode ?? (err as { status?: unknown }).status ?? null,
          };
        }
        const afterStale = await mastra.backgroundTaskManager!.getTask(task.id);
        const deadline = Date.now() + 8_000;
        let afterStaleLive = afterStale;
        while (afterStaleLive?.status === 'suspended' && Date.now() < deadline) {
          await sleep(200);
          afterStaleLive = await mastra.backgroundTaskManager!.getTask(task.id);
        }
        if (afterStaleLive?.status === 'suspended') {
          await mastra.backgroundTaskManager!.resume(task.id, { answer: 'prod' });
        }
        await sleep(1_500);
        const after = await mastra.backgroundTaskManager!.getTask(task.id);
        let second: Record<string, unknown> = {};
        try {
          await mastra.backgroundTaskManager!.resume(task.id, { answer: 'staging' });
          second = { threw: false };
        } catch (err) {
          second = {
            threw: true,
            message: err instanceof Error ? err.message : String(err),
            statusCode: (err as { statusCode?: unknown }).statusCode ?? (err as { status?: unknown }).status ?? null,
          };
        }
        resumed = {
          status: after?.status ?? null,
          result: after?.result ?? null,
          secondResume: second,
        };
      }
      evidence.needsInput = {
        stream: which,
        modelSteps: run.log.slice(),
        suspendPayload: task?.suspendPayload ?? null,
        suspendedAt: task?.suspendedAt ?? null,
        staleResume: stale,
        afterResume: resumed,
        transcript: await recall(run.memory, `thread-ask-${stamp}`, `res-ask-${stamp}`),
        execute: executions.filter((e) => e.mode === 'ask'),
      };
    }

    // --- cancel stays off the model transcript ---
    {
      let release: () => void = () => undefined;
      hold = new Promise<void>((resolve) => {
        release = resolve;
      });
      const steps: Step[] = [
        { kind: 'tool', name: 'runTask', input: '{"mode":"hold"}' },
        { kind: 'text', text: 'Started the task.' },
      ];
      const beforeCancelHooks = hooks.cancelled;
      const run = await runStream({
        id: 'cancel-agent',
        prompt: 'Start a task I will cancel.',
        steps,
        resourceId: `res-cancel-${stamp}`,
        threadId: `thread-cancel-${stamp}`,
      });
      const boundary = await Promise.race([
        run.consumer.then(() => 'ended' as const),
        sleep(8_000).then(() => 'still-open' as const),
      ]);
      const running = await mastra.backgroundTaskManager?.listTasks({ agentId: 'cancel-agent' });
      const taskId = running?.tasks?.find((t) => t.status === 'running' || t.status === 'pending')?.id;
      if (taskId) await mastra.backgroundTaskManager!.cancel(taskId);
      const stepsBeforeSettle = run.log.length;
      release();
      await Promise.race([run.consumer, sleep(8_000)]);
      await sleep(800);
      evidence.cancel = {
        streamAtCancel: boundary,
        taskId: taskId ?? null,
        cancelHooks: hooks.cancelled - beforeCancelHooks,
        modelSteps: run.log.slice(),
        stepsGrewAfterCancel: run.log.length - stepsBeforeSettle,
        transcript: await recall(run.memory, `thread-cancel-${stamp}`, `res-cancel-${stamp}`),
      };
    }

    // --- caps and attempt budget are not Mastra's ---
    {
      let release: () => void = () => undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      mastra.backgroundTaskManager?.registerStaticExecutor('task-runner:company-spike:job', {
        execute: async () => {
          await gate;
          return { ok: true };
        },
      });
      const first = await mastra.backgroundTaskManager!.enqueue({
        agentId: 'task-runner:company-spike',
        toolName: 'task-runner:company-spike:job',
        toolCallId: `cap-1-${Date.now()}`,
        runId: `cap-run-1-${Date.now()}`,
        args: {},
      });
      const second = await mastra.backgroundTaskManager!.enqueue({
        agentId: 'task-runner:company-spike',
        toolName: 'task-runner:company-spike:job',
        toolCallId: `cap-2-${Date.now()}`,
        runId: `cap-run-2-${Date.now()}`,
        args: {},
      });
      const capIds = new Set([first.task.toolCallId, second.task.toolCallId]);
      let statuses: string[] = [];
      let byCall: Record<string, string> = {};
      const capDeadline = Date.now() + 8_000;
      do {
        const listed = await mastra.backgroundTaskManager!.listTasks({ agentId: 'task-runner:company-spike' });
        const ours = listed.tasks.filter((t) => capIds.has(t.toolCallId));
        statuses = ours.map((t) => t.status).sort();
        byCall = Object.fromEntries(ours.map((t) => [t.toolCallId, t.status]));
        if (statuses.includes('running') && statuses.includes('pending')) break;
        await sleep(100);
      } while (Date.now() < capDeadline);
      release();
      await sleep(500);

      mastra.backgroundTaskManager?.registerStaticExecutor('task-runner:company-spike:fail', {
        execute: async () => {
          throw new Error('budget-probe failed');
        },
      });
      const failed = await mastra.backgroundTaskManager!.enqueue({
        agentId: 'task-runner:company-spike',
        toolName: 'task-runner:company-spike:fail',
        toolCallId: `budget-1-${Date.now()}`,
        runId: `budget-run-1-${Date.now()}`,
        args: {},
        maxRetries: 0,
      });
      const settled = await mastra.backgroundTaskManager!.waitForNextTask([failed.task.id], { timeoutMs: 8_000 });
      const ourBudget = resolveTaskRunnerSettings(null);
      evidence.caps = {
        mastraPerOwnerConcurrency: 1,
        companyMaxConcurrentTasks: ourBudget.maxConcurrentTasks,
        companyMaxAttemptsPerTask: ourBudget.maxAttemptsPerTask,
        sharedBudgetEnv: 'TASK_RUNNER_MAX_CONCURRENT_RUNS',
        ownerStatuses: statuses,
        enqueuedFirst: first.task.status,
        enqueuedSecond: second.task.status,
        byCall,
        mastraFailedStatus: settled.status,
        ourSettleWhileBudgetRemains: taskRunSettleStatus({ status: 'failed' }, 1, ourBudget.maxAttemptsPerTask),
        enqueueHasRequestContext: false,
      };
    }

    // --- Session.queueSignal requestContext (the bridge wake) ---
    {
      const scopeCalls: Array<Record<string, unknown>> = [];
      const steps: Step[] = [{ kind: 'text', text: 'Hello from the user turn.' }];
      const log: string[] = [];
      const model = scriptedModel(steps, log);
      const memory = new Memory({ storage: store, options: { lastMessages: 20, semanticRecall: false } });
      const agent = new Agent({
        id: 'signal-agent',
        name: 'signal-agent',
        instructions: 'Answer briefly.',
        model,
        tools: {
          probeScope: createTool({
            id: 'probeScope',
            description: 'Read scope',
            inputSchema: z.object({}),
            execute: async (_input, ctx) => {
              let toolResult: unknown;
              let threw: string | undefined;
              try {
                toolResult = await listMyTasksTool.execute(
                  { includeClosed: false },
                  { requestContext: ctx.requestContext },
                );
              } catch (err) {
                threw = err instanceof Error ? err.message : String(err);
              }
              scopeCalls.push({ ...scopeOf(ctx.requestContext), toolResult, threw: threw ?? null });
              return toolResult ?? { error: 'threw', message: threw ?? 'unknown' };
            },
          }),
        },
        memory,
      });
      const controller = new AgentController({
        id: 'spike-374-controller',
        storage: store,
        memory,
        agent,
        modes: [{ id: 'default', name: 'Default', default: true, defaultModelId: 'stub/stub' }],
        initialState: { yolo: true },
      } as never);
      await controller.init();
      const session = await controller.createSession({
        resourceId: 'res-signal',
        id: 'sess-signal',
        ownerId: controller.id,
      } as never);
      await session.thread.create({});
      const threadId = session.thread.getId();
      const userRc = new RequestContext();
      userRc.set('agentId', 'a-spike');
      userRc.set('companyId', 'c-spike');
      await session.sendMessage({ content: 'Hello', requestContext: userRc } as never);

      steps.push({ kind: 'tool', name: 'probeScope', input: '{}' });
      steps.push({ kind: 'text', text: 'Woken without a stored scope.' });
      await session.queueSignal({
        type: 'reactive',
        tagName: 'task-progress',
        contents: 'Background task done: "Search AI news".',
      } as never);

      const bare = scopeCalls.slice();
      steps.push({ kind: 'tool', name: 'probeScope', input: '{}' });
      steps.push({ kind: 'text', text: 'Woken with an explicit scope.' });
      const passed = new RequestContext();
      passed.set('agentId', 'a-spike');
      passed.set('companyId', 'c-spike');
      await session.queueSignal(
        {
          type: 'reactive',
          tagName: 'task-progress',
          contents: 'Background task done: "Search AI news".',
        } as never,
        { requestContext: passed } as never,
      );
      evidence.queueSignal = {
        threadId,
        modelSteps: log.slice(),
        bareWake: bare,
        explicitRequestContextWake: scopeCalls.slice(bare.length),
      };
      await controller.shutdown?.();
    }

    const tables = await store.pool.query(
      `select table_schema, table_name
       from information_schema.tables
       where table_schema in ('public', 'spike374') and table_type = 'BASE TABLE'
       order by 1, 2`,
    );
    evidence.tables = tables.rows;
    const coreRoot = path.join(repo, 'packages/mastra/node_modules/@mastra/core');
    const scanned = scanPackage(coreRoot, ['notifyAgentOnFinish', 'wokenRunsEndAfterTurn', 'TaskPayload']);
    const typesDts = readFileSync(path.join(coreRoot, 'dist/background-tasks/types.d.ts'), 'utf8');
    const resumeBlock = typesDts.slice(
      typesDts.indexOf('export interface ResumeOptions'),
      typesDts.indexOf('export type TaskDateColumn'),
    );
    evidence.packageSymbols = {
      filesRead: scanned.filesRead,
      notifyAgentOnFinish: scanned.hits.notifyAgentOnFinish,
      wokenRunsEndAfterTurn: scanned.hits.wokenRunsEndAfterTurn,
      taskPayloadPositiveControl: scanned.hits.TaskPayload,
      resumeOptions: [...resumeBlock.matchAll(/^\s{4}(\w+)\??:/gm)].map((m) => m[1]),
    };

    const idle = evidence.idleDone as {
      streamAtHoldBoundary: string;
      modelStepsAfterRelease: string[];
      transcript: { hasResult: boolean; texts: string[] };
    };
    const until = evidence.untilIdleDone as {
      stream: string;
      modelSteps: string[];
      probes: Array<{ toolResult?: { error?: string }; agentId: string | null }>;
      transcript: { hasResult: boolean; texts: string[] };
    };
    const failed = evidence.failed as {
      transcript: { hasSecret: boolean; texts: string[] };
      taskErrors: Array<{ messageHasSecret: boolean }>;
      modelSteps: string[];
    };
    const needs = evidence.needsInput as {
      suspendPayload: { question?: string } | null;
      staleResume: { threw?: boolean; statusCode?: unknown; statusAfterStaleCall?: string };
      afterResume: { status?: string; secondResume?: { threw?: boolean; statusCode?: unknown; message?: string } };
    };
    const signal = evidence.queueSignal as {
      bareWake: Array<{ toolResult?: { error?: string }; agentId: string | null }>;
      explicitRequestContextWake: Array<{ toolResult?: { error?: string }; agentId: string | null }>;
    };

    assert.equal(idle.streamAtHoldBoundary, 'ended', 'idle stream should finish while the task is still held');
    assert.equal(
      idle.modelStepsAfterRelease.filter((s) => s.startsWith('tool:probeScope') || s.startsWith('text:Reply once')).length,
      0,
      'releasing a deferred task after the stream ends should not start the scripted follow-up',
    );

    assert.equal(until.stream, 'ended');
    assert.equal(until.transcript.hasResult, true);
    assert.ok(until.modelSteps.some((s) => s.includes('Reply once')));
    assert.equal(until.probes[0]?.toolResult?.error, undefined);
    assert.equal(until.probes[0]?.agentId, 'a-spike');

    assert.equal(failed.transcript.textsHaveSecret, false);
    assert.equal(failed.transcript.jsonHasSecret, true);
    assert.equal(failed.taskErrors.some((e) => e.messageHasSecret), true);

    assert.equal(needs.suspendPayload?.question, 'Which environment, prod or staging?');
    assert.equal(needs.afterResume.status, 'completed');
    assert.notEqual(needs.staleResume.statusCode, 409);
    assert.notEqual(needs.afterResume.secondResume?.statusCode, 409);

    const caps = evidence.caps as {
      ownerStatuses: string[];
      mastraFailedStatus: string;
      ourSettleWhileBudgetRemains: string;
    };
    assert.ok(caps.ownerStatuses.includes('running'));
    assert.ok(caps.ownerStatuses.includes('pending'));
    assert.equal(caps.mastraFailedStatus, 'failed');
    assert.equal(caps.ourSettleWhileBudgetRemains, 'pending');

    const cancel = evidence.cancel as { stepsGrewAfterCancel: number; transcript: { texts: string[] } };
    assert.equal(cancel.stepsGrewAfterCancel, 0);
    assert.equal(
      cancel.transcript.texts.filter((t) => t !== 'Start a task I will cancel.').some((t) => /cancel/i.test(t)),
      false,
    );

    const symbols = evidence.packageSymbols as {
      filesRead: number;
      notifyAgentOnFinish: boolean;
      wokenRunsEndAfterTurn: boolean;
      taskPayloadPositiveControl: boolean;
      resumeOptions: string[];
    };
    assert.ok(symbols.filesRead > 0, 'the package walk must read files under @mastra/core');
    assert.equal(symbols.taskPayloadPositiveControl, true, 'TaskPayload must be found, or the absence checks are an empty walk');
    assert.equal(symbols.notifyAgentOnFinish, false);
    assert.equal(symbols.wokenRunsEndAfterTurn, false);
    assert.deepEqual(symbols.resumeOptions, ['onNoSlot']);

    assert.equal(signal.bareWake[0]?.toolResult?.error, 'missing_scope');
    assert.equal(signal.bareWake[0]?.agentId, null);
    assert.notEqual(signal.explicitRequestContextWake[0]?.toolResult?.error, 'missing_scope');
    assert.equal(signal.explicitRequestContextWake[0]?.agentId, 'a-spike');
  } finally {
    writeFileSync(outFile, JSON.stringify(evidence, null, 2));
    await mastra?.shutdown().catch(() => undefined);
    await store?.close().catch(() => undefined);
  }
});
