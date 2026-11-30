'use client';

import * as React from 'react';
import { useEffect, useState } from 'react';
import { TERMINAL_HEARTBEAT_STATUSES } from '@tourbillon/shared/terminal-heartbeat-statuses';
import type { JobLiveSnapshot } from '@/lib/jobs';
import { HeartbeatRunStatusBadge } from '@/lib/heartbeat-status-badge';

const POLL_INTERVAL_MS = 2000;

/**
 * #385: the run-status badge in the heartbeat detail page header.
 *
 * page.tsx is a server component, so the badge needs a client island to stay
 * current. It reuses the SAME live endpoint the Overview tab already polls
 * (`/api/jobs/heartbeat/:runId/live`, see JobDetailLive) — no new API, no table.
 * Polling runs only while the status is non-terminal and stops on any
 * TERMINAL_HEARTBEAT_STATUSES value (single source of truth from
 * @tourbillon/shared). A transient fetch error is swallowed; the next tick retries.
 */
export function HeartbeatRunStatusLive({
  runId,
  initialStatus,
}: {
  runId: string;
  initialStatus: string;
}) {
  const [status, setStatus] = useState(initialStatus);

  useEffect(() => {
    if (TERMINAL_HEARTBEAT_STATUSES.has(status as never)) return;

    const interval = setInterval(async () => {
      try {
        const res = await fetch(`/api/jobs/heartbeat/${encodeURIComponent(runId)}/live`);
        if (!res.ok) return;
        const data = (await res.json()) as JobLiveSnapshot;
        const next = data?.heartbeatRun?.status;
        if (typeof next === 'string' && next && next !== status) {
          setStatus(next);
        }
      } catch {
        // ignore transient fetch errors while polling — same behaviour as JobDetailLive
      }
    }, POLL_INTERVAL_MS);

    return () => clearInterval(interval);
  }, [runId, status]);

  return <HeartbeatRunStatusBadge status={status} />;
}
