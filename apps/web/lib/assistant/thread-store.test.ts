/**
 * UI-2: the assistant thread store issues exactly one SQL statement per write, scoped to
 * (thread, resource, agent) or (user, company, agent), with no read before the write.
 * '@tourbillon/db' is replaced by a recorder; statements are rendered with drizzle's PG dialect.
 */
import { describe, it, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';

const dialect = new PgDialect();
const executed: Array<{ sql: string; params: unknown[] }> = [];
let nextRows: unknown[] = [];

describe('UI-2 assistant thread store', () => {
  let store: typeof import('./thread-store');

  before(async () => {
    const Module = require('module');
    const originalRequire = Module.prototype.require;
    Module.prototype.require = function (this: { filename?: string }, id: string) {
      if (id === '@tourbillon/db') {
        return {
          db: {
            execute: async (q: SQL) => {
              const { sql, params } = dialect.sqlToQuery(q);
              executed.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
              return nextRows;
            },
          },
        };
      }
      return originalRequire.apply(this, arguments as unknown as [string]);
    };
    store = await import('./thread-store');
  });

  beforeEach(() => {
    executed.length = 0;
    nextRows = [{ id: 't1', thread_id: 't1' }];
  });

  const scope = { threadId: 't1', resourceId: 'company-c1:chat:free', agentId: 'a1' };
  const pinScope = { userKey: 'u1', companyId: 'c1', agentId: 'a1' };

  it('rename: one UPDATE of the title, scoped to thread + resource + agent', async () => {
    assert.equal(await store.renameAssistantThreadRow(scope, 'New title'), true);
    assert.equal(executed.length, 1);
    const [{ sql, params }] = executed;
    assert.match(sql, /^UPDATE "mastra_threads" SET title = \$1,/);
    assert.doesNotMatch(sql, /metadata =|SELECT/);
    assert.match(
      sql,
      /WHERE id = \$2 AND "resourceId" = \$3 AND COALESCE\(NULLIF\(metadata, ''\)::jsonb, '\{\}'::jsonb\)->>'agentId' = \$4::text RETURNING id$/,
    );
    assert.deepEqual(params, ['New title', 't1', 'company-c1:chat:free', 'a1']);
    nextRows = [];
    assert.equal(await store.renameAssistantThreadRow(scope, 'x'), false, 'no row matched → false');
  });

  it('mark read: one UPDATE setting a single metadata key in place', async () => {
    assert.equal(await store.markAssistantThreadReadRow(scope, 'm9'), true);
    assert.equal(executed.length, 1);
    const [{ sql, params }] = executed;
    assert.match(
      sql,
      /^UPDATE "mastra_threads" SET metadata = jsonb_set\(COALESCE\(NULLIF\(metadata, ''\)::jsonb, '\{\}'::jsonb\), \$1::text\[\], to_jsonb\(\$2::text\), true\)/,
    );
    assert.doesNotMatch(sql, /title =/);
    assert.match(
      sql,
      /WHERE id = \$3 AND "resourceId" = \$4 AND COALESCE\(NULLIF\(metadata, ''\)::jsonb, '\{\}'::jsonb\)->>'agentId' = \$5::text/,
    );
    assert.deepEqual(params, ['{assistantReadMessageId}', 'm9', 't1', 'company-c1:chat:free', 'a1']);
  });

  it('pin: one INSERT into the per-user table, capped per agent, idempotent', async () => {
    assert.equal(await store.pinAssistantThread(pinScope, 't1'), true);
    assert.equal(executed.length, 1);
    const [{ sql, params }] = executed;
    assert.match(sql, /^INSERT INTO assistant_thread_pins \(user_key, company_id, agent_id, thread_id\) SELECT/);
    assert.match(sql, /ON CONFLICT \(user_key, thread_id\) DO UPDATE/);
    assert.doesNotMatch(sql, /mastra_threads/);
    assert.deepEqual(params.slice(0, 4), ['u1', 'c1', 'a1', 't1']);
    assert.equal(params[params.length - 1], store.ASSISTANT_MAX_PINS_PER_AGENT);
    nextRows = [];
    assert.equal(await store.pinAssistantThread(pinScope, 't2'), false, 'cap reached → false');
  });

  it('unpin and list are scoped to user + company + agent', async () => {
    await store.unpinAssistantThread(pinScope, 't1');
    nextRows = [{ thread_id: 'b' }, { thread_id: 'a' }];
    assert.deepEqual(await store.listPinnedAssistantThreadIds(pinScope), ['b', 'a']);
    assert.equal(executed.length, 2);
    assert.match(executed[0].sql, /^DELETE FROM assistant_thread_pins WHERE user_key = \$1 AND company_id = \$2 AND agent_id = \$3 AND thread_id = \$4$/);
    assert.deepEqual(executed[0].params, ['u1', 'c1', 'a1', 't1']);
    assert.match(executed[1].sql, /^SELECT thread_id FROM assistant_thread_pins WHERE user_key = \$1 AND company_id = \$2 AND agent_id = \$3 ORDER BY created_at DESC LIMIT \$4$/);
  });

  describe('ASYNC-0 Slice B active thread (assistant_active_threads)', () => {
    const active = { companyId: 'c1', agentId: 'a1' };

    it('get: one SELECT by (company, agent); null when unset', async () => {
      nextRows = [{ thread_id: 't9' }];
      assert.equal(await store.getActiveAssistantThreadId(active), 't9');
      assert.equal(executed.length, 1);
      assert.match(executed[0].sql, /^SELECT thread_id FROM assistant_active_threads WHERE company_id = \$1 AND agent_id = \$2$/);
      assert.deepEqual(executed[0].params, ['c1', 'a1']);
      nextRows = [];
      assert.equal(await store.getActiveAssistantThreadId(active), null);
    });

    it('set (Clear chat): one upsert; the new thread always replaces the old one', async () => {
      await store.setActiveAssistantThread(active, 't-new');
      assert.equal(executed.length, 1);
      const [{ sql, params }] = executed;
      assert.match(sql, /^INSERT INTO assistant_active_threads \(company_id, agent_id, thread_id, updated_at\) VALUES \(\$1, \$2, \$3, now\(\)\)/);
      assert.match(sql, /ON CONFLICT \(company_id, agent_id\) DO UPDATE SET thread_id = EXCLUDED\.thread_id, updated_at = now\(\)$/);
      assert.doesNotMatch(sql, /mastra_threads/);
      assert.deepEqual(params, ['c1', 'a1', 't-new']);
    });

    it('claim (backfill): insert-if-unset, or replace only the stale thread; never overrides a concurrent Clear', async () => {
      nextRows = [{ thread_id: 't1' }];
      assert.equal(await store.claimActiveAssistantThread(active, 't1', null), true);
      assert.match(executed[0].sql, /ON CONFLICT \(company_id, agent_id\) DO NOTHING RETURNING thread_id$/);
      assert.deepEqual(executed[0].params, ['c1', 'a1', 't1']);
      assert.equal(await store.claimActiveAssistantThread(active, 't1', 'gone'), true);
      assert.match(
        executed[1].sql,
        /^UPDATE assistant_active_threads SET thread_id = \$1, updated_at = now\(\) WHERE company_id = \$2 AND agent_id = \$3 AND thread_id = \$4 RETURNING thread_id$/,
      );
      assert.deepEqual(executed[1].params, ['t1', 'c1', 'a1', 'gone']);
      nextRows = [];
      assert.equal(await store.claimActiveAssistantThread(active, 't1', null), false, 'already pinned → false');
      assert.equal(executed.length, 3);
    });
  });
});
