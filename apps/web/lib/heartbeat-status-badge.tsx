import * as React from 'react';
import { Badge } from '@/components/ui/badge';
import { cn } from '@/lib/utils';

/**
 * #385: heartbeat-specific run-status badge for the heartbeat detail page header.
 *
 * Deliberately NOT the generic StatusBadge: its shared variants do not match the
 * colours Derek asked for here (its `running` is `secondary`, `succeeded` is
 * `default`), and re-tinting the shared table would visually regress every other
 * StatusBadge call site (jobs list, approvals, inbox). This badge layers explicit
 * Tailwind colour classes over the neutral `outline` variant instead, so only the
 * heartbeat detail header changes.
 *
 * Status vocabulary: HEARTBEAT_STATUSES in @tourbillon/shared/heartbeat-status
 * (queued | running | succeeded | failed | cancelled | coalesced | skipped).
 * `timed_out` is mapped defensively (never written by the current schema, but the
 * brief calls for an amber treatment for it and it costs one table row).
 * Anything unknown falls back to the muted grey, never the destructive red.
 */
const BLUE_LIVE = 'bg-blue-100 text-blue-700 dark:bg-blue-950 dark:text-blue-300';
const GREEN = 'bg-green-100 text-green-700 dark:bg-green-950 dark:text-green-300';
const RED = 'bg-red-100 text-red-700 dark:bg-red-950 dark:text-red-300';
const AMBER = 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-200';
const MUTED = 'bg-muted text-muted-foreground';

/** Resolved separately so the status→colour table is testable without React. */
export function heartbeatStatusClasses(status: string): string {
  const normalized = status.trim().toLowerCase().replace(/\s+/g, '_');
  switch (normalized) {
    // Non-terminal: running pulses subtly to signal liveness; queued stays muted.
    case 'running':
      return `${BLUE_LIVE} animate-pulse`;
    case 'succeeded':
      return GREEN;
    case 'failed':
      return RED;
    case 'cancelled':
    case 'timed_out':
      return AMBER;
    // Muted terminal/queued states — neutral, never error-coloured.
    case 'queued':
    case 'coalesced':
    case 'skipped':
      return MUTED;
    default:
      return MUTED;
  }
}

export function heartbeatStatusLabel(status: string): string {
  const label = status.replace(/_/g, ' ');
  return label.charAt(0).toUpperCase() + label.slice(1);
}

export function HeartbeatRunStatusBadge({ status }: { status: string }) {
  return (
    <Badge
      variant="outline"
      data-testid="heartbeat-run-status-badge"
      data-status={status}
      className={cn('h-auto border-transparent px-2.5 py-1 text-xs font-semibold', heartbeatStatusClasses(status))}
    >
      {heartbeatStatusLabel(status)}
    </Badge>
  );
}
