'use client';

/**
 * #281 — Connection tab for external-harness agents (Hermes / OpenCode).
 *
 * Summary of the stored bind (token shown only as Configured / Not set — the value
 * never leaves the server) plus the same connection fields used on the Hire Agent
 * form, wired to the `updateHarnessConnection` server action. The Test connection
 * button lives inside those fields and probes the draft values, falling back to the
 * stored token when the token box is left blank.
 */

import { useActionState } from 'react';
import type { ActionResult } from '@/lib/action-result';
import { useActionToast } from '@/hooks/use-action-toast';
import { ActionSubmitButton } from '@/components/action-form';
import { redactBaseURL } from '@/lib/provider-safety';
import { HarnessConnectionFields } from '../harness-connection-fields';
import { externalHarnessLabel, type ExternalHarnessKind } from '@tourbillon/shared/harness-agent';

export interface AgentConnectionSummary {
  mode: string;
  command?: string;
  localBaseUrl?: string;
  harnessBaseUrl?: string;
  callbackBaseUrl?: string;
  hasApiToken: boolean;
}

interface AgentConnectionFormProps {
  agentId: string;
  kind: ExternalHarnessKind;
  summary: AgentConnectionSummary;
  updateConnection: (prev: ActionResult | null, formData: FormData) => Promise<ActionResult>;
}

function SummaryRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1.5">
      <span className="text-xs uppercase tracking-wide text-muted-foreground">{label}</span>
      <span className="text-right font-mono text-sm break-all">{value}</span>
    </div>
  );
}

export function AgentConnectionForm({ agentId, kind, summary, updateConnection }: AgentConnectionFormProps) {
  const [state, formAction] = useActionState(updateConnection, null);
  useActionToast(state);

  const transport =
    summary.mode === 'remote'
      ? summary.harnessBaseUrl
        ? redactBaseURL(summary.harnessBaseUrl)
        : '—'
      : summary.command
        ? summary.command
        : summary.localBaseUrl
          ? redactBaseURL(summary.localBaseUrl)
          : '—';

  return (
    <div className="space-y-6">
      <div className="rounded-md border border-input p-4">
        <h3 className="mb-2 text-sm font-medium">Current connection</h3>
        <div className="divide-y divide-border">
          <SummaryRow label="Harness" value={externalHarnessLabel(kind)} />
          <SummaryRow label="Mode" value={summary.mode === 'remote' ? 'Remote (HTTP)' : 'Local (same host)'} />
          <SummaryRow label="Transport" value={transport} />
          <SummaryRow
            label="Callback"
            value={summary.callbackBaseUrl ? redactBaseURL(summary.callbackBaseUrl) : 'Default (this server)'}
          />
          <SummaryRow label="Token" value={summary.hasApiToken ? 'Configured' : 'Not set'} />
        </div>
        {state && !state.ok && <p className="mt-2 text-xs text-destructive">{state.error}</p>}
      </div>

      <form action={formAction} className="space-y-4">
        <input type="hidden" name="agentId" value={agentId} />
        <HarnessConnectionFields
          agentId={agentId}
          tokenPlaceholder={summary.hasApiToken ? '•••••••• (stored — leave blank to keep)' : 'Optional token'}
          defaultValues={{
            kind,
            mode: summary.mode,
            command: summary.command,
            localBaseUrl: summary.localBaseUrl,
            harnessBaseUrl: summary.harnessBaseUrl,
            callbackBaseUrl: summary.callbackBaseUrl,
          }}
        />
        <ActionSubmitButton label="Save connection" />
      </form>
    </div>
  );
}
