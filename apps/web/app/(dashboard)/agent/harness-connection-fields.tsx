'use client';

/**
 * #281 — connection-first fields for external-harness agents (Hermes, OpenCode).
 *
 * Reused by the Hire Agent form (create) and the agent detail Connection tab
 * (edit). Inputs carry plain `name` attributes so they participate in the
 * parent server-action form; the Test connection button calls the board
 * server action with the current draft values without saving anything.
 */

import { useEffect, useState } from 'react';
import {
  testHarnessConnectionAction,
  type HarnessConnectionTestActionOutcome,
} from '@/lib/harness/connection-action';
import type { HarnessProbeResult } from '@/lib/harness/connection-test';

/**
 * Watches the create form's `runtimeType` radio group (if present) so
 * native-only sections can hide themselves when External harness is selected.
 * Returns null when the page has no runtime radio (e.g. the detail-page
 * Connection tab, where the fields are always shown).
 */
export function useExternalHarnessSelected(): boolean | null {
  const [external, setExternal] = useState<boolean | null>(null);

  useEffect(() => {
    const radios = Array.from(
      document.querySelectorAll<HTMLInputElement>('input[type="radio"][name="runtimeType"]'),
    );
    const sync = () => {
      if (radios.length === 0) {
        setExternal(null);
        return;
      }
      setExternal(radios.some((r) => r.checked && r.value === 'external'));
    };
    sync();
    radios.forEach((r) => r.addEventListener('change', sync));
    return () => radios.forEach((r) => r.removeEventListener('change', sync));
  }, []);

  return external;
}

/** Renders children only while External harness is not selected. */
export function HideWhenExternalHarness({ children }: { children: React.ReactNode }) {
  const external = useExternalHarnessSelected();
  if (external === true) return null;
  return <>{children}</>;
}

export interface HarnessConnectionValues {
  kind?: string;
  mode?: string;
  command?: string;
  localBaseUrl?: string;
  harnessBaseUrl?: string;
  callbackBaseUrl?: string;
}

interface HarnessConnectionFieldsProps {
  /** Stored values for the detail-page edit form; omit on the create form. */
  defaultValues?: HarnessConnectionValues;
  /** When set, Test connection may fall back to this agent's stored token. */
  agentId?: string;
  /** Placeholder for the token field (edit forms show a stored hint). */
  tokenPlaceholder?: string;
}

const inputClass = 'w-full rounded-md border border-input bg-background px-3 py-2 text-sm';

const PROBE_LABELS: Record<string, string> = {
  agentCard: 'Agent card',
  auth: 'Token',
  executable: 'Executable',
  callback: 'Callback',
  config: 'Configuration',
};

const STATUS_CLASS: Record<HarnessProbeResult['status'], string> = {
  ok: 'text-emerald-600 dark:text-emerald-400',
  warn: 'text-amber-600 dark:text-amber-400',
  fail: 'text-destructive',
  skipped: 'text-muted-foreground',
};

export function HarnessConnectionFields({
  defaultValues,
  agentId,
  tokenPlaceholder,
}: HarnessConnectionFieldsProps) {
  const external = useExternalHarnessSelected();

  const [kind, setKind] = useState(defaultValues?.kind ?? '');
  const [mode, setMode] = useState<'local' | 'remote'>(
    defaultValues?.mode === 'remote' ? 'remote' : 'local',
  );
  const [command, setCommand] = useState(defaultValues?.command ?? '');
  const [localBaseUrl, setLocalBaseUrl] = useState(defaultValues?.localBaseUrl ?? '');
  const [harnessBaseUrl, setHarnessBaseUrl] = useState(defaultValues?.harnessBaseUrl ?? '');
  const [apiToken, setApiToken] = useState('');
  const [callbackBaseUrl, setCallbackBaseUrl] = useState(defaultValues?.callbackBaseUrl ?? '');

  const [testing, setTesting] = useState(false);
  const [testOutcome, setTestOutcome] = useState<HarnessConnectionTestActionOutcome | null>(null);

  if (external === false) return null;

  async function runTest() {
    setTesting(true);
    setTestOutcome(null);
    const bind: Record<string, unknown> = { harness: kind, mode };
    if (command.trim()) bind.command = command.trim();
    if (localBaseUrl.trim()) bind.localBaseUrl = localBaseUrl.trim();
    if (harnessBaseUrl.trim()) bind.harnessBaseUrl = harnessBaseUrl.trim();
    if (callbackBaseUrl.trim()) bind.callbackBaseUrl = callbackBaseUrl.trim();
    try {
      const out = await testHarnessConnectionAction({
        agentId,
        bind,
        tokenOverride: apiToken.trim() || undefined,
      });
      setTestOutcome(out);
    } catch (err) {
      setTestOutcome({
        ok: false,
        error: err instanceof Error ? err.message : 'Connection test failed.',
      });
    } finally {
      setTesting(false);
    }
  }

  return (
    <div className="space-y-1.5 rounded-md border border-input p-3">
      <span className="text-sm font-medium">External harness connection</span>
      <p className="text-xs text-muted-foreground mb-2">
        The harness runs its own model and tools. Tourbillon wakes it and gates the board tools it
        may call back into.
      </p>

      <div className="grid grid-cols-2 gap-3">
        <div className="space-y-1.5">
          <label htmlFor="harnessKind" className="text-sm font-medium">
            Harness
          </label>
          <select
            id="harnessKind"
            name="harnessKind"
            value={kind}
            required
            onChange={(e) => setKind(e.target.value)}
            className={inputClass}
          >
            <option value="">Select…</option>
            <option value="hermes">Hermes</option>
            <option value="opencode">OpenCode</option>
          </select>
        </div>
        <div className="space-y-1.5">
          <label htmlFor="harnessMode" className="text-sm font-medium">
            Mode
          </label>
          <select
            id="harnessMode"
            name="harnessMode"
            value={mode}
            onChange={(e) => setMode(e.target.value === 'remote' ? 'remote' : 'local')}
            disabled={!kind}
            className={inputClass}
          >
            <option value="local">Local (same host)</option>
            <option value="remote">Remote (HTTP)</option>
          </select>
        </div>
      </div>

      {kind && mode === 'local' && (
        <>
          <div className="space-y-1.5">
            <label htmlFor="harnessCommand" className="text-sm font-medium">
              Command
            </label>
            <input
              id="harnessCommand"
              name="harnessCommand"
              type="text"
              value={command}
              onChange={(e) => setCommand(e.target.value)}
              placeholder="hermes run --in -"
              className={`${inputClass} font-mono`}
            />
            <p className="text-xs text-muted-foreground">
              CLI invoked per wake with the heartbeat envelope on stdin. Required unless a base URL
              below is set.
            </p>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="harnessLocalBaseUrl" className="text-sm font-medium">
              Local base URL
            </label>
            <input
              id="harnessLocalBaseUrl"
              name="harnessLocalBaseUrl"
              type="text"
              value={localBaseUrl}
              onChange={(e) => setLocalBaseUrl(e.target.value)}
              placeholder="http://127.0.0.1:9119"
              className={`${inputClass} font-mono`}
            />
            <p className="text-xs text-muted-foreground">
              Loopback HTTP endpoint of a locally running harness gateway (alternative to command).
            </p>
          </div>
        </>
      )}

      {kind && mode === 'remote' && (
        <>
          <div className="space-y-1.5">
            <label htmlFor="harnessBaseUrl" className="text-sm font-medium">
              Harness base URL
            </label>
            <input
              id="harnessBaseUrl"
              name="harnessBaseUrl"
              type="text"
              value={harnessBaseUrl}
              onChange={(e) => setHarnessBaseUrl(e.target.value)}
              placeholder="https://hermes.example.ts.net"
              className={`${inputClass} font-mono`}
            />
            <p className="text-xs text-muted-foreground">
              HTTPS recommended. Remote traffic is explicit opt-in.
            </p>
          </div>
          <div className="space-y-1.5">
            <label htmlFor="harnessApiToken" className="text-sm font-medium">
              API token
            </label>
            <input
              id="harnessApiToken"
              name="harnessApiToken"
              type="password"
              value={apiToken}
              onChange={(e) => setApiToken(e.target.value)}
              autoComplete="new-password"
              placeholder={tokenPlaceholder ?? 'Min 16 characters — sent as Bearer'}
              className={inputClass}
            />
            <p className="text-xs text-muted-foreground">
              Sent as <span className="font-mono">Authorization: Bearer</span>. Never displayed
              after saving.
            </p>
          </div>
        </>
      )}

      {kind && (
        <div className="space-y-1.5">
          <label htmlFor="harnessCallbackBaseUrl" className="text-sm font-medium">
            Callback base URL
            <span className="ml-1 text-xs font-normal text-muted-foreground">(optional)</span>
          </label>
          <input
            id="harnessCallbackBaseUrl"
            name="harnessCallbackBaseUrl"
            type="text"
            value={callbackBaseUrl}
            onChange={(e) => setCallbackBaseUrl(e.target.value)}
            placeholder="http://127.0.0.1:3002"
            className={`${inputClass} font-mono`}
          />
          <p className="text-xs text-muted-foreground">
            How the harness reaches this Tourbillon server. Defaults to loopback; set a LAN or
            Tailscale address for remote harnesses.
          </p>
        </div>
      )}

      {kind && (
        <div className="pt-1">
          <button
            type="button"
            onClick={runTest}
            disabled={testing}
            className="inline-flex items-center justify-center rounded-md border border-border px-3 py-1.5 text-sm font-medium hover:bg-accent disabled:opacity-50"
          >
            {testing ? 'Testing…' : 'Test connection'}
          </button>
          {testOutcome && !testOutcome.ok && (
            <p className="mt-2 text-sm text-destructive">{testOutcome.error}</p>
          )}
          {testOutcome && testOutcome.ok && (
            <ul className="mt-2 space-y-1">
              {testOutcome.results.map((r) => (
                <li key={`${r.probe}-${r.detail}`} className="flex items-start gap-2 text-xs">
                  <span className={`font-medium uppercase ${STATUS_CLASS[r.status]}`}>
                    {r.status}
                  </span>
                  <span>
                    <span className="font-medium">{PROBE_LABELS[r.probe] ?? r.probe}</span>
                    {r.detail ? <span className="text-muted-foreground"> — {r.detail}</span> : null}
                  </span>
                </li>
              ))}
            </ul>
          )}
          <p className="mt-1 text-xs text-muted-foreground">
            Tests never start work in the harness and never save anything.
          </p>
        </div>
      )}
    </div>
  );
}
