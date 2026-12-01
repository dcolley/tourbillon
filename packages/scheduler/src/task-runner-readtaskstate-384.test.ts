/**
 * TB-384 P05 (core): the REAL createDefaultTaskRunnerDeps.readTaskState (task-runner.ts:875)
 * must carry the STORED result into the settle fan-out — never the wake's own output text.
 *
 * The committed RB-6 cell (task-runner-369.test.ts) injects a fake readTaskState, so it
 * cannot see a production mutant that drops `result` from the real reader: the poll then
 * silently falls back to `opts.resultText` (the wake output). These cells run the real
 * deps over an in-memory Postgres (PGlite, repo migrations), a real claim/settle/activity
 * path, and the REAL redis-backed publisher (ioredis stubbed in the require cache, same
 * portable pattern as task-runner-softs.test.ts).
 *
 * Phase 1 pins the truth table: a result stored mid-run (completeMyTask-style) with a wake
 * that returns NO output must announce STORED-A on the done envelope and never OUTPUT-B.
 * Phase 2 (same file) keeps the fallback honest: a wake WITH output and no stored result
 * announces OUTPUT-B — so the two strings are provably distinguishable, and killing the
 * reader cannot pass by making everything empty.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { readMigrationFiles } from 'drizzle-orm/migrator';
import {
  addChatTask,
  getChatTask,
  type ChatTaskDb,
} from '@tourbillon/db';
import {
  createDefaultTaskRunnerDeps,
  pollTaskRunner,
  type TaskRunnerDeps,
} from './task-runner';
import type { WakeResult } from './wake-runner';

// task-runner.ts imports @tourbillon/db at module load, which validates DATABASE_URL eagerly.
process.env.DATABASE_URL ??= 'postgres://unused@127.0.0.1:1/unused';

interface Published {
  channel: string;
  payload: string;
}
const published: Published[] = [];

const fakeRedisClient = {
  publish: (channel: string, payload: string) => {
    published.push({ channel, payload });
    return Promise.resolve(1);
  },
  disconnect: () => undefined,
  on: () => fakeRedisClient,
};
{
  const require_ = createRequire(import.meta.url);
  const redisPath = require_.resolve('./redis');
  const stub = {
    id: redisPath,
    filename: redisPath,
    loaded: true,
    exports: { createConnection: () => fakeRedisClient, connection: fakeRedisClient },
    children: [],
    paths: [],
  } as unknown as NodeJS.Require['cache'][string];
  require_.cache[redisPath] = stub;
}

/** emitProgress is fire-and-forget behind a dynamic import — let the microtasks drain. */
const settle = () => new Promise((r) => setTimeout(r, 50));

const MIGRATIONS = fileURLToPath(new URL('../../db/src/migrations', import.meta.url));
const JOURNAL = (
  JSON.parse(readFileSync(path.join(MIGRATIONS, 'meta', '_journal.json'), 'utf8')) as {
    entries: { tag: string; when: number }[];
  }
).entries;
const WHEN_LATEST = JOURNAL[JOURNAL.length - 1]!.when;

/** Apply every migration in the journal (same rule as drizzle's migrator / the db suite). */
async function migrateUp(client: PGlite): Promise<void> {
  await client.exec(`
    create schema if not exists drizzle;
    create table if not exists drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint);
  `);
  for (const m of readMigrationFiles({ migrationsFolder: MIGRATIONS })) {
    if (m.folderMillis > WHEN_LATEST) break;
    for (const chunk of m.sql) {
      if (chunk.trim()) await client.exec(chunk);
    }
    await client.query('insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)', [
      m.hash,
      m.folderMillis,
    ]);
  }
}

async function freshDb() {
  const client = new PGlite();
  await migrateUp(client);
  const db = drizzle(client);
  await client.exec(`
    insert into companies (id, name, slug, issue_prefix) values ('c1', 'Bug Hunt', 'bug-hunt', 'BH');
    insert into agents (id, company_id, name, role, title, url_key) values
      ('a1', 'c1', 'Assistant', 'cto', 'The Assistant', 'assistant');
  `);
  return { client, db: db as unknown as ChatTaskDb };
}

const SCOPE = { companyId: 'c1', agentId: 'a1' };

test('P05: real readTaskState — the stored STORED-A rides the done envelope; the wake output OUTPUT-B never does', async () => {
  const { client, db } = await freshDb();
  try {
    // A pending Run Task whose result was stored mid-run (completeMyTask-style write).
    const task = await addChatTask(SCOPE, { title: 'Compile the quarterly report' }, db);
    assert.ok(task);
    // Seed the stored result directly — the column, exactly as the result-route/tool path
    // leaves it while the task is still claimable.
    await client.exec(
      `update chat_tasks set result = 'STORED-A' where id = '${task!.id}'`,
    );

    const deps: TaskRunnerDeps = createDefaultTaskRunnerDeps({
      database: db,
      log: { info: () => undefined },
      startWake: async (job) =>
        ({ runId: job.runId ?? 'run-1', status: 'succeeded' }) as WakeResult,
    });
    // The reader under test must be the PRODUCTION one (task-runner.ts:875), not an override.
    assert.ok(deps.readTaskState, 'real deps carry readTaskState');
    const row0 = (await getChatTask(SCOPE, { id: task!.id }, db))!;
    assert.equal(row0.result, 'STORED-A');

    published.length = 0;
    const summary = await pollTaskRunner(deps, { maxConcurrentRuns: 2 });
    assert.equal(summary.started.length, 1, 'the pending row was claimed');
    await summary.started[0]!.done;
    await settle();

    assert.equal(published.length, 2, 'started + terminal envelope through the REAL publisher');
    assert.equal(published[0]!.channel, 'sse:c1');
    const done = JSON.parse(published[1]!.payload);
    assert.equal(done.type, 'chat_task_progress');
    assert.equal(done.stage, 'done');
    assert.equal(done.status, 'succeeded');
    assert.equal(done.chatTaskId, task!.id);
    // The truth: STORED-A announced (redactThenClamp is a no-op on this clean text), and
    // the wake-output string class OUTPUT-B is nowhere. Mutant P05 (reader drops `result`)
    // lands HERE: stored.result undefined -> no fallback exists (no outputText) -> detail
    // key missing -> deepEqual fails.
    assert.deepEqual(done, {
      type: 'chat_task_progress',
      companyId: 'c1',
      agentId: 'a1',
      chatTaskId: task!.id,
      runId: summary.started[0]!.runId,
      stage: 'done',
      status: 'succeeded',
      title: 'Compile the quarterly report',
      detail: 'STORED-A',
    });
    assert.equal(JSON.stringify(done).includes('OUTPUT-B'), false);

    // Direct reader pin: the production readTaskState returns the result KEY at all.
    const read = await deps.readTaskState!(SCOPE.companyId, SCOPE.agentId, task!.id);
    assert.deepEqual(read, { status: 'done', notes: null, result: 'STORED-A' });
  } finally {
    await client.close();
  }
});

test('P05 fallback honesty: with NO stored result the wake output OUTPUT-B rides the done envelope', async () => {
  const { client, db } = await freshDb();
  try {
    const task = await addChatTask(SCOPE, { title: 'Summarize the inbox' }, db);
    const deps: TaskRunnerDeps = createDefaultTaskRunnerDeps({
      database: db,
      log: { info: () => undefined },
      startWake: async (job) =>
        ({ runId: job.runId ?? 'run-1', status: 'succeeded', outputText: 'OUTPUT-B' }) as WakeResult,
    });

    published.length = 0;
    const summary = await pollTaskRunner(deps, { maxConcurrentRuns: 2 });
    assert.equal(summary.started.length, 1);
    await summary.started[0]!.done;
    await settle();

    assert.equal(published.length, 2);
    const done = JSON.parse(published[1]!.payload);
    assert.equal(done.stage, 'done');
    // Stored empty -> the wake output legitimately announces (and the settle wrote it).
    assert.equal(done.detail, 'OUTPUT-B');
    const row = (await getChatTask(SCOPE, { id: task!.id }, db))!;
    assert.equal(row.result, 'OUTPUT-B');
  } finally {
    await client.close();
  }
});
