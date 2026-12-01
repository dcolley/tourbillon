/**
 * PTTP-4: completeMyTask stores `result` separately from `note`, getMyTask reads it
 * back scoped to the request context, and the stored text is capped and redacted.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it, before, after, beforeEach } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { drizzle as drizzlePglite } from 'drizzle-orm/pglite';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import { eq } from 'drizzle-orm';
import * as dbSchema from '@tourbillon/db/schema';
import { CHAT_TASK_RESULT_CAP } from '@tourbillon/db';
import {
  CHAT_TASK_TOOLS,
  CHAT_TASK_TOOL_IDS,
  RUN_TASK_WAKE_CHAT_TASK_TOOLS,
  completeMyTaskTool,
  getMyTaskTool,
  listMyTasksTool,
} from './chat-task-tools';
import { setToolDbForTests, type ToolDb } from './tool-db';
import { clearKnownSecrets, registerKnownSecrets } from '@tourbillon/shared/redact-error';
import { setChatTaskProgressPublisher, type ChatTaskProgressPublishEvent } from '../concierge-signal';

const MIGRATIONS_DIR = path.join(__dirname, '../../../db/src/migrations');
const CO = 'tb369-co';
const AG = 'tb369-ag';
const CO_B = 'tb369-co-b';
const AG_B = 'tb369-ag-b';
const SECRET = 'sk-test-abcdefghij';

let client: PGlite;
let database: ToolDb;
let published: ChatTaskProgressPublishEvent[];

const context = { requestId: 'tb369', agentId: AG, companyId: CO, runId: 'run-369' };

async function seed(id: string, companyId: string, agentId: string, status = 'in_progress') {
  await database.insert(dbSchema.chatTasks).values({
    id,
    companyId,
    agentId,
    title: `Title ${id}`,
    status,
    notes: 'ask: confirm the vendor',
  } as never);
}

describe('chat-task-tools-tb369', () => {
  before(async () => {
    client = new PGlite();
    for (const m of readMigrationFiles({ migrationsFolder: MIGRATIONS_DIR })) {
      for (const chunk of m.sql) if (chunk.trim()) await client.exec(chunk);
    }
    database = drizzlePglite(client, { schema: dbSchema }) as unknown as ToolDb;
  });

  after(async () => {
    setChatTaskProgressPublisher(null);
    setToolDbForTests(null);
    await client?.close();
  });

  beforeEach(async () => {
    await client.exec('TRUNCATE companies CASCADE');
    for (const [id, slug] of [[CO, 'tb369'], [CO_B, 'tb369b']] as const) {
      await database.insert(dbSchema.companies).values({
        id, name: id, slug, issuePrefix: id === CO ? 'T369' : 'T36B', createdAt: new Date(), updatedAt: new Date(),
      } as never);
    }
    for (const [id, companyId, urlKey] of [[AG, CO, 'tb369'], [AG_B, CO_B, 'tb369b']] as const) {
      await database.insert(dbSchema.agents).values({
        id, companyId, name: id, urlKey, title: id, role: 'cto',
        assignedSkills: [], assignedToolsets: [], runtimeConfig: {}, adapterType: 'lmstudio', modelId: 'test/model',
        active: true, createdAt: new Date(), updatedAt: new Date(),
      } as never);
    }
    published = [];
    setChatTaskProgressPublisher((event) => {
      published.push(event);
    });
    setToolDbForTests(database);
  });

  it('M4: getMyTask is registered in all three groups', () => {
    assert.ok(CHAT_TASK_TOOL_IDS.includes('getMyTask'));
    assert.equal(CHAT_TASK_TOOLS.getMyTask, getMyTaskTool);
    assert.equal(RUN_TASK_WAKE_CHAT_TASK_TOOLS.getMyTask, getMyTaskTool);
    assert.equal(getMyTaskTool.id, 'getMyTask');
  });

  it('AC1: completeMyTask stores result, not the note, and announces a short detail', async () => {
    await seed('task-1', CO, AG);
    const done = (await completeMyTaskTool.execute!(
      { id: 'task-1', note: 'left a note', result: `shipped ${SECRET} and the report` },
      { requestContext: context } as never,
    )) as { ok: boolean; task?: { result?: string; notes?: string } };
    assert.equal(done.ok, true);
    assert.match(done.task?.notes ?? '', /left a note/);
    assert.equal(done.task?.notes?.includes('shipped'), false);
    assert.match(done.task?.result ?? '', /\[redacted\]/);
    assert.equal(done.task?.result?.includes(SECRET), false);
    const row = await database.select().from(dbSchema.chatTasks).where(eq(dbSchema.chatTasks.id, 'task-1'));
    assert.equal(row[0]?.result?.includes(SECRET), false);
    assert.equal(published.length, 1);
    assert.equal(published[0]?.stage, 'done');
    assert.match(published[0]?.detail ?? '', /\[redacted\]/);
    assert.ok((published[0]?.detail ?? '').length <= 300);
  });

  it('AC2: listMyTasks summarizes and getMyTask returns the capped result', async () => {
    await seed('task-long', CO, AG);
    const long = 'R'.repeat(9000);
    await completeMyTaskTool.execute!(
      { id: 'task-long', result: long },
      { requestContext: context } as never,
    );
    const listed = (await listMyTasksTool.execute!(
      { includeClosed: true },
      { requestContext: context } as never,
    )) as { tasks: Array<{ id: string; result?: string; resultTruncated?: boolean }> };
    const summary = listed.tasks.find((t) => t.id === 'task-long');
    assert.ok(summary?.result);
    assert.equal(summary.result.length, 300);
    assert.equal(summary.resultTruncated, true);
    const ignoredScope = { id: 'task-long', companyId: CO_B, agentId: AG_B };
    const full = (await getMyTaskTool.execute!(
      ignoredScope as { id: string },
      { requestContext: context } as never,
    )) as { ok: boolean; task: { result: string; ask?: string } };
    assert.equal(full.ok, true);
    assert.ok(full.task.result.length <= CHAT_TASK_RESULT_CAP);
    assert.match(full.task.result, /\[truncated\]/);
    assert.equal(full.task.ask, 'confirm the vendor');
  });

  it('M7: another company task is task_not_found and nothing of it leaks', async () => {
    await seed('task-b', CO_B, AG_B, 'done');
    const foreign = { id: 'task-b', companyId: CO_B, agentId: AG_B };
    const denied = (await getMyTaskTool.execute!(
      foreign as { id: string },
      { requestContext: context } as never,
    )) as { error?: string; task?: unknown };
    assert.equal(denied.error, 'task_not_found');
    assert.equal(denied.task, undefined);
    assert.equal(JSON.stringify(denied).includes('Title task-b'), false);
    assert.equal(JSON.stringify(denied).includes(CO_B), false);
  });

  it('missing scope reads nothing', async () => {
    await seed('task-1', CO, AG, 'done');
    const missed = (await getMyTaskTool.execute!({ id: 'task-1' }, {} as never)) as { error?: string };
    assert.equal(missed.error, 'missing_scope');
  });

  it('RB-5: updateMyTask off done clears the stored result', async () => {
    await seed('task-re', CO, AG);
    await completeMyTaskTool.execute!(
      { id: 'task-re', result: 'OLD-RESULT-R1' },
      { requestContext: context } as never,
    );
    const { updateMyTaskTool } = await import('./chat-task-tools');
    await updateMyTaskTool.execute!(
      { id: 'task-re', status: 'pending' },
      { requestContext: context } as never,
    );
    const again = (await getMyTaskTool.execute!(
      { id: 'task-re' },
      { requestContext: context } as never,
    )) as { task: { result?: string; status: string } };
    assert.equal(again.task.status, 'pending');
    assert.equal(again.task.result, undefined);
  });

  // ─── MUST-M / RB-4 (rev3): the tool-done event detail redacts THEN cuts ───────────────
  const KEY = ['sk', 'test', 'abcdefghij'].join('-'); // 18 chars
  const KNOWN = 'zzkn0wnv4lue9';
  const FILL = 'o'; // absent from both fixtures

  function assertNoFragment(out: string, secret: string, label: string) {
    for (let i = 0; i + 4 <= secret.length; i += 1) {
      const gram = secret.slice(i, i + 4);
      assert.equal(out.includes(gram), false, `${label}: 4-gram ${JSON.stringify(gram)} at ${i} survived`);
    }
  }

  it('RB-4 rev3: completeMyTask detail — straddling key at 296 leaves no fragment (slice-before-redact dies)', async () => {
    await seed('task-straddle', CO, AG);
    await completeMyTaskTool.execute!(
      { id: 'task-straddle', result: FILL.repeat(295) + '!' + KEY + ' ok done.' },
      { requestContext: context } as never,
    );
    assert.equal(published.length, 1);
    const detail = published[0]?.detail ?? '';
    assert.ok(detail.length <= 300);
    assertNoFragment(detail, KEY, 'tool-done straddling key');
    // The placeholder straddles the 300 cut at offset 296 — only its harmless prefix
    // is visible; the security property is assertNoFragment.
    assert.match(detail, /\[red/);
    assertNoFragment(JSON.stringify(published), KEY, 'published event');
  });

  it('RB-4 rev3: completeMyTask detail — registered known secret straddling the cut is scrubbed', async () => {
    registerKnownSecrets([KNOWN]);
    try {
      await seed('task-known', CO, AG);
      await completeMyTaskTool.execute!(
        { id: 'task-known', result: FILL.repeat(295) + '!' + KNOWN + ' ok done.' },
        { requestContext: context } as never,
      );
      assert.equal(published.length, 1);
      const detail = published[0]?.detail ?? '';
      assertNoFragment(detail, KNOWN, 'tool-done straddling known secret');
      assert.match(detail, /\[red/);
    } finally {
      clearKnownSecrets();
    }
  });

  // ─── N12 (chat-task-queries.ts:82): same-company, OTHER-agent tasks stay invisible ────
  it('N12: a task of ANOTHER agent in the SAME company is task_not_found (getMyTask + listMyTasks, no title leak)', async () => {
    const AG_SIB = 'tb369-ag-sib';
    await database.insert(dbSchema.agents).values({
      id: AG_SIB, companyId: CO, name: AG_SIB, urlKey: 'tb369sib', title: AG_SIB, role: 'cto',
      assignedSkills: [], assignedToolsets: [], runtimeConfig: {}, adapterType: 'lmstudio', modelId: 'test/model',
      active: true, createdAt: new Date(), updatedAt: new Date(),
    } as never);
    await seed('task-sibling', CO, AG_SIB, 'done');
    const denied = (await getMyTaskTool.execute!(
      { id: 'task-sibling' },
      { requestContext: context } as never,
    )) as { error?: string; task?: unknown };
    assert.equal(denied.error, 'task_not_found');
    assert.equal(denied.task, undefined);
    assert.equal(JSON.stringify(denied).includes('Title task-sibling'), false);
    assert.equal(JSON.stringify(denied).includes('confirm the vendor'), false);
    const listed = (await listMyTasksTool.execute!(
      { includeClosed: true },
      { requestContext: context } as never,
    )) as { tasks: Array<{ id: string }> };
    assert.equal(listed.tasks.some((t) => t.id === 'task-sibling'), false);
    assert.equal(JSON.stringify(listed).includes('task-sibling'), false);
  });

  // ─── N11: the scope guard is pinned on the REAL Mastra tool-invocation path ───────────
  // Mastra validates tool input against inputSchema BEFORE execute; a non-strict zod
  // object STRIPS unknown keys, which is what makes forged scope ids inert today. These
  // cells pin all three links of that chain: the schema shape, the stripping, and the
  // denial. N11b (schema gains companyId/agentId and execute uses them) fails the shape
  // pin AND the stripping assertion AND the denial.
  it('N11: getMyTask inputSchema accepts only {id} (shape deepEqual [id])', () => {
    const shape = (getMyTaskTool.inputSchema as unknown as { shape: Record<string, unknown> }).shape;
    assert.deepEqual(Object.keys(shape).sort(), ['id']);
  });

  it('N11: a real Mastra invocation with forged companyId/agentId strips them and returns task_not_found', async () => {
    await seed('task-forged', CO, AG, 'done');
    const forged = { id: 'task-forged', companyId: CO_B, agentId: AG_B };
    const parsed = (getMyTaskTool.inputSchema as unknown as { parse(v: unknown): Record<string, unknown> }).parse(forged);
    // What execute() ACTUALLY receives through the Mastra validation layer:
    console.log('[N11] execute() input keys after Mastra inputSchema validation:', JSON.stringify(Object.keys(parsed).sort()));
    assert.deepEqual(Object.keys(parsed).sort(), ['id']);
    const got = (await getMyTaskTool.execute!(
      parsed as { id: string },
      { requestContext: { requestId: 'tb369', agentId: AG_B, companyId: CO_B, runId: 'run-forged' } } as never,
    )) as { error?: string; task?: { id: string } };
    assert.equal(got.error, 'task_not_found');
    assert.equal(got.task, undefined);
    // And agent A reading its own task still works (the denial is scope, not absence).
    const own = (await getMyTaskTool.execute!(
      parsed as { id: string },
      { requestContext: context } as never,
    )) as { ok?: boolean; task?: { id: string } };
    assert.equal(own.ok, true);
    assert.equal(own.task?.id, 'task-forged');
  });

  // ─── N11r (TB-384 gate): the validation is driven through MASTRA's own function ──────
  // The cells above parse with inputSchema themselves; the gate demands the real path:
  // Mastra 1.81's Tool layer runs `validateToolInput(this.inputSchema, inputData, this.id)`
  // before execute (dist/tool-CT0-cyFQ.js), and the agent loop uses the same helper. Drive
  // THAT function, then execute what IT returned. N11b (inputSchema widened with
  // companyId/agentId) stops stripping there -> the model keys reach execute -> leaf.
  it('N11r: Mastra validateToolInput (the pre-execute path) strips model-supplied scope keys', async () => {
    const { validateToolInput } = await import('@mastra/core/tools');
    await seed('task-forged-m', CO, AG, 'done');
    const forged = { id: 'task-forged-m', companyId: CO_B, agentId: AG_B };
    const v = validateToolInput(
      getMyTaskTool.inputSchema as never,
      forged,
      'getMyTask',
    ) as { data?: Record<string, unknown>; error?: unknown };
    assert.equal(v.error, undefined, 'the declared shape is valid');
    assert.ok(v.data);
    assert.deepEqual(Object.keys(v.data!).sort(), ['id'],
      'Mastra hands execute ONLY the declared keys — forged companyId/agentId are stripped');
    assert.equal('companyId' in v.data!, false);
    assert.equal('agentId' in v.data!, false);
    // Execute what the validation path RETURNED, under a foreign context: denial by scope.
    const got = (await getMyTaskTool.execute!(
      v.data as { id: string },
      { requestContext: { requestId: 'tb369', agentId: AG_B, companyId: CO_B, runId: 'run-forged-m' } } as never,
    )) as { error?: string; task?: unknown };
    assert.equal(got.error, 'task_not_found');
    assert.equal(got.task, undefined);
  });

  it('N11r: execute is a typed pick over inputData — forged scope keys never reach getChatTask even unvalidated', async () => {
    // Bypassing validation entirely (the belt under the suspend/resume and direct-call
    // paths): execute reads only inputData.id, so a foreign task stays invisible. The N11
    // mutant (execute honours inputData.companyId/agentId) finds the foreign row here -> leaf.
    await seed('task-foreign-m', CO_B, AG_B, 'done');
    const forged = { id: 'task-foreign-m', companyId: CO_B, agentId: AG_B } as never;
    const got = (await getMyTaskTool.execute!(
      forged,
      { requestContext: context } as never,
    )) as { error?: string; task?: unknown };
    assert.equal(got.error, 'task_not_found',
      'scoped execute ignores the forged keys and never reads the foreign row');
    assert.equal(JSON.stringify(got).includes('Title task-foreign-m'), false);
    // Positive control: the foreign agent with its own context DOES see it.
    const foreign = (await getMyTaskTool.execute!(
      { id: 'task-foreign-m' },
      { requestContext: { requestId: 'tb369', agentId: AG_B, companyId: CO_B, runId: 'run-foreign-m' } } as never,
    )) as { ok?: boolean; task?: { id: string } };
    assert.equal(foreign.ok, true);
    assert.equal(foreign.task?.id, 'task-foreign-m');
  });
});
