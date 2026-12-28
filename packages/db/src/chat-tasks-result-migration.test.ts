/**
 * PTTP-4: migration 0026 (nullable chat_tasks.result) and its rollback file,
 * against a real Postgres (PGlite, in memory) with the repo's own migrations applied.
 * No external database is touched.
 *
 * The down file must remove the 0026 journal row as well as drop the column —
 * otherwise `pnpm db:migrate` after a rollback skips 0026 and the column never
 * comes back. The up/down/up block below fails on a down file that forgets the DELETE.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { readMigrationFiles } from 'drizzle-orm/migrator';

const MIGRATIONS = path.join(__dirname, 'migrations');
const TAG = '0026_chat_tasks_result';
const DOWN = path.join(__dirname, '..', 'rollback', `${TAG}.down.sql`);
const WHEN = (
  JSON.parse(readFileSync(path.join(MIGRATIONS, 'meta', '_journal.json'), 'utf8')) as {
    entries: { tag: string; when: number }[];
  }
).entries.find((e) => e.tag === TAG)!.when;

/** Same rule as drizzle's migrator; stops at 0026. */
async function migrateUp(client: PGlite, throughMillis = WHEN): Promise<void> {
  await client.exec(`
    create schema if not exists drizzle;
    create table if not exists drizzle.__drizzle_migrations (id serial primary key, hash text not null, created_at bigint);
  `);
  const last = await client.query<{ created_at: string | null }>(
    'select created_at from drizzle.__drizzle_migrations order by created_at desc limit 1',
  );
  const lastAt = last.rows[0]?.created_at ? Number(last.rows[0].created_at) : 0;
  for (const m of readMigrationFiles({ migrationsFolder: MIGRATIONS })) {
    if (m.folderMillis <= lastAt) continue;
    if (m.folderMillis > throughMillis) break;
    for (const chunk of m.sql) {
      if (chunk.trim()) await client.exec(chunk);
    }
    await client.query('insert into drizzle.__drizzle_migrations (hash, created_at) values ($1, $2)', [
      m.hash,
      m.folderMillis,
    ]);
  }
}

function splitStatements(text: string): string[] {
  return text
    .split('\n')
    .filter((line) => !line.trim().startsWith('--'))
    .join('\n')
    .split(/;\s*(?:\n|$)/)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function columnExists(client: PGlite, table: string, column: string): Promise<boolean> {
  const res = await client.query<{ n: number }>(
    `select count(*)::int as n from information_schema.columns where table_schema = 'public' and table_name = $1 and column_name = $2`,
    [table, column],
  );
  return res.rows[0].n === 1;
}

async function journalRows(client: PGlite, createdAt?: number): Promise<number> {
  const res = createdAt === undefined
    ? await client.query<{ n: number }>('select count(*)::int as n from drizzle.__drizzle_migrations')
    : await client.query<{ n: number }>(
        'select count(*)::int as n from drizzle.__drizzle_migrations where created_at = $1',
        [createdAt],
      );
  return res.rows[0].n;
}

describe('migration 0026 (chat_tasks.result)', () => {
  it('is additive: only adds nullable chat_tasks.result', () => {
    const stmts = splitStatements(readFileSync(path.join(MIGRATIONS, `${TAG}.sql`), 'utf8'));
    assert.deepEqual(stmts, ['ALTER TABLE "chat_tasks" ADD COLUMN "result" text']);
  });

  it('rollback file only drops chat_tasks.result and the 0026 journal row', () => {
    const stmts = splitStatements(readFileSync(DOWN, 'utf8'));
    assert.deepEqual(stmts, [
      'ALTER TABLE "chat_tasks" DROP COLUMN IF EXISTS "result"',
      `DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = ${WHEN}`,
    ]);
    assert.equal(WHEN, 1793520000000);
  });

  it('up, down, up again; the journal row goes with the column so re-migrate restores it', async () => {
    const client = new PGlite();
    try {
      await migrateUp(client);
      assert.equal(await columnExists(client, 'chat_tasks', 'result'), true, 'result column after up');
      assert.equal(await journalRows(client, WHEN), 1);

      await client.exec(`
        insert into companies (id, name, slug, issue_prefix) values ('c1', 'C', 'c', 'C');
        insert into agents (id, company_id, name, role, title, url_key) values ('a1', 'c1', 'A', 'general', 'T', 'a');
        insert into chat_tasks (id, company_id, agent_id, title, result) values ('t1', 'c1', 'a1', 'Draft the runbook', 'STORED-RESULT');
        insert into chat_tasks (id, company_id, agent_id, title) values ('t2', 'c1', 'a1', 'No result yet');
      `);
      const seeded = (await client.query<{ result: string | null }>(
        'select result from chat_tasks where id = $1',
        ['t1'],
      )).rows[0]!;
      assert.equal(seeded.result, 'STORED-RESULT');
      const before = await journalRows(client);

      for (const stmt of splitStatements(readFileSync(DOWN, 'utf8'))) {
        await client.exec(stmt);
      }
      assert.equal(await columnExists(client, 'chat_tasks', 'result'), false, 'result column after down');
      assert.equal(await journalRows(client, WHEN), 0, '0026 journal row must be removed by the down file');
      assert.equal(await journalRows(client), before - 1);
      const surviving = await client.query<{ id: string; title: string }>(
        'select id, title from chat_tasks order by id',
      );
      assert.deepEqual(
        surviving.rows.map((row) => row.title),
        ['Draft the runbook', 'No result yet'],
        'chat tasks themselves survive the rollback',
      );

      await migrateUp(client);
      assert.equal(await columnExists(client, 'chat_tasks', 'result'), true, 'result column after re-up');
      assert.equal(await journalRows(client, WHEN), 1);
      assert.equal(await journalRows(client), before);
      const restored = await client.query<{ id: string; result: string | null }>(
        'select id, result from chat_tasks order by id',
      );
      assert.deepEqual(
        restored.rows.map((row) => row.result),
        [null, null],
        're-created result column is null; the down file does not backfill',
      );
    } finally {
      await client.close();
    }
  });
});
