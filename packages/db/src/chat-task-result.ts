/**
 * PTTP-4 (#369): bounds for a chat task's stored result and the notice that announces it.
 * The column stays nullable text (migration 0026). The cap is applied in the writers.
 */
import { redactSecrets } from '@tourbillon/shared/redact-error';

/** Stored `chat_tasks.result` cap (MUST-S4). */
export const CHAT_TASK_RESULT_CAP = 8000;
/** Done-event `detail` cap, applied before redaction so the redactor sees a bounded string. */
export const CHAT_TASK_RESULT_DETAIL_CAP = 300;
/** Visible marker when the stored result was cut. Distinct from the notice ellipsis. */
export const CHAT_TASK_RESULT_TRUNCATED = '\n[truncated]';

/**
 * Redact, then cap. A secret past the cap is dropped with the tail; a secret inside
 * the kept prefix is replaced before the marker is applied. Empty input stays empty.
 */
export function prepareStoredChatTaskResult(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  const over = trimmed.length > CHAT_TASK_RESULT_CAP;
  const slice = over ? trimmed.slice(0, CHAT_TASK_RESULT_CAP) : trimmed;
  let redacted = redactSecrets(slice);
  if (!over) return redacted;
  const room = CHAT_TASK_RESULT_CAP - CHAT_TASK_RESULT_TRUNCATED.length;
  if (redacted.length > room) redacted = redacted.slice(0, Math.max(0, room));
  return redacted + CHAT_TASK_RESULT_TRUNCATED;
}
