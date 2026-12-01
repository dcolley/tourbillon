-- Reverses 0026_chat_tasks_result.sql (PTTP-4: nullable chat_tasks.result).
-- Drizzle has no down migrations, so this is applied by hand when rolling back:
--   psql "$DATABASE_URL" -f packages/db/rollback/0026_chat_tasks_result.down.sql
-- Dropping the column forgets stored task results. The chat task list itself survives.
-- The journal row for 0026 in drizzle.__drizzle_migrations is removed too.
-- Run rollbacks newest first (see README.md in this folder).
ALTER TABLE "chat_tasks" DROP COLUMN IF EXISTS "result";
DELETE FROM "drizzle"."__drizzle_migrations" WHERE "created_at" = 1793520000000;
