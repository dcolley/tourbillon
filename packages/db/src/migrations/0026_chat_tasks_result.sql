-- PTTP-4 (#369): nullable chat_tasks.result. No backfill — existing rows stay null.
ALTER TABLE "chat_tasks" ADD COLUMN "result" text;
