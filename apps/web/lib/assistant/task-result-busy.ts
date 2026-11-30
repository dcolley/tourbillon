/**
 * PTTP-4 (#369): while the concierge processes a task-completion wake, the chat shows
 * one busy row. It clears when an assistant reply lands after that notice, on error,
 * or when the timeout elapses. Title-only done lines (no stored result) do not count —
 * those settles did not wake with a result to check.
 */
import * as React from 'react';

export const TASK_RESULT_BUSY_LABEL = 'Checking results…';
export const TASK_RESULT_BUSY_TIMEOUT_MS = 45_000;
/** Marker taskProgressSignalPayload writes into a done notice that carries a result. */
export const TASK_RESULT_BUSY_MARK = 'Result:';

export interface TaskResultBusyItem {
  kind: string;
  id?: string;
  stage?: string;
  text?: string;
  at?: string;
}

export interface TaskResultBusyRow {
  label: string;
  noticeId: string;
  clearsAt: number;
}

export function taskResultBusyRow(
  items: readonly TaskResultBusyItem[],
  opts: { now: number; hasError?: boolean; timeoutMs?: number },
): TaskResultBusyRow | null {
  if (opts.hasError) return null;
  let noticeIndex = -1;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const item = items[i];
    if (!item) continue;
    if (
      item.kind === 'notice' &&
      item.stage === 'done' &&
      typeof item.text === 'string' &&
      item.text.includes(TASK_RESULT_BUSY_MARK)
    ) {
      noticeIndex = i;
      break;
    }
  }
  if (noticeIndex < 0) return null;
  const notice = items[noticeIndex];
  if (!notice) return null;
  for (let i = noticeIndex + 1; i < items.length; i += 1) {
    const later = items[i];
    if (later?.kind === 'assistant' && typeof later.text === 'string' && later.text.trim().length > 0) {
      return null;
    }
  }
  const at = notice.at ? Date.parse(notice.at) : Number.NaN;
  if (Number.isNaN(at)) return null;
  const timeoutMs = opts.timeoutMs ?? TASK_RESULT_BUSY_TIMEOUT_MS;
  const clearsAt = at + timeoutMs;
  if (opts.now >= clearsAt) return null;
  return {
    label: TASK_RESULT_BUSY_LABEL,
    noticeId: notice.id ?? `notice-${noticeIndex}`,
    clearsAt,
  };
}

/** Re-renders once when the busy row's timeout elapses so the row leaves without a new message. */
export function useTaskResultBusy(
  items: readonly TaskResultBusyItem[],
  hasError: boolean,
): { label: string } | null {
  const [now, setNow] = React.useState(() => Date.now());
  const row = taskResultBusyRow(items, { now, hasError });
  const noticeId = row?.noticeId;
  const clearsAt = row?.clearsAt;
  React.useEffect(() => {
    if (noticeId === undefined || clearsAt === undefined) return;
    const delay = Math.max(0, clearsAt - Date.now());
    const timer = setTimeout(() => setNow(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [noticeId, clearsAt]);
  return row ? { label: row.label } : null;
}
