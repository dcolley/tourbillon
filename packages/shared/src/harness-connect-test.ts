/**
 * #281 — Connection test: pure probe planning + classification.
 *
 * The web app (`apps/web/lib/harness/connection-test.ts`) performs the network/spawn
 * probes; everything about *what the answers mean* lives here so it is unit-testable
 * without sockets. Tests are advisory per-probe (ok/warn/fail) — never a save gate —
 * and benign by construction: we never send A2A `message/send` (that would dispatch
 * work) and never spawn the operator's bind command.
 *
 * Never put a token value in a probe result.
 */
import type { HermesHarnessBind } from './hermes-harness';
import type { OpencodeHarnessBind } from './opencode-harness';

export type HarnessProbeStatus = 'ok' | 'warn' | 'fail' | 'skipped';

export type HarnessProbeName =
  | 'config' // bind itself is unusable (unknown harness, bad endpoint URL)
  | 'agentCard' // Hermes GET /.well-known/agent.json
  | 'auth' // Hermes benign JSONRPC probe / OpenCode GET /skill
  | 'executable' // command binds: executable presence only
  | 'callback'; // return leg: Tourbillon callback surface reachable

export interface HarnessProbeResult {
  probe: HarnessProbeName;
  status: HarnessProbeStatus;
  detail: string;
}

/** Per-probe wall clock. Slow harnesses are a fail, not a hang. */
export const HARNESS_PROBE_TIMEOUT_MS = 5000;
/** Never buffer more than this from a probe response. */
export const HARNESS_PROBE_MAX_BODY_BYTES = 64 * 1024;

export type AnyHarnessBind = HermesHarnessBind | OpencodeHarnessBind;

/** True when the bind talks HTTP (as opposed to only spawning a command). */
export function harnessBindHasHttp(bind: AnyHarnessBind): boolean {
  return Boolean(bind.localBaseUrl || bind.harnessBaseUrl);
}

/** Origin to probe for the forward leg, or null when the bind is command-only. */
export function harnessBindHttpOrigin(bind: AnyHarnessBind): string | null {
  return bind.harnessBaseUrl ?? bind.localBaseUrl ?? null;
}

/** JSON-RPC code the Hermes gateway returns for refused/unauthorized requests (measured 2026-11-02). */
export const HERMES_JSONRPC_UNAUTHORIZED = -32050;

/**
 * Benign A2A JSONRPC request for the Hermes auth probe: `tasks/get` on a dummy id can
 * never dispatch work — an accepted token answers with a task/method error envelope,
 * a refused token answers 401/403 or -32050.
 */
export function buildHarnessConnectTaskGetRequest(id: string): {
  jsonrpc: '2.0';
  id: string;
  method: 'tasks/get';
  params: { id: string };
} {
  return { jsonrpc: '2.0', id, method: 'tasks/get', params: { id: 'tourbillon-connect-test' } };
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Classify a network/spawn failure into a fail result (message kept short, no secrets). */
export function classifyUnreachable(err: unknown, target: string, probe: HarnessProbeName = 'callback'): HarnessProbeResult {
  const reason = err instanceof Error ? err.message : String(err);
  return {
    probe,
    status: 'fail',
    detail: `${target} unreachable — ${reason.slice(0, 200)}`,
  };
}

/** Hermes agent card (`GET {origin}/.well-known/agent.json`). */
export function classifyAgentCardProbe(input: {
  httpStatus: number;
  card: unknown;
  target: string;
}): HarnessProbeResult {
  const { httpStatus, card, target } = input;
  if (httpStatus >= 200 && httpStatus < 300) {
    if (isJsonObject(card) && typeof card.name === 'string') {
      return { probe: 'agentCard', status: 'ok', detail: `Agent card found at ${target} (name: ${card.name})` };
    }
    return { probe: 'agentCard', status: 'warn', detail: `${target} answered 200 but no usable agent card` };
  }
  if (httpStatus === 404) {
    return { probe: 'agentCard', status: 'warn', detail: `${target} reachable, but no agent card at /.well-known/agent.json` };
  }
  return { probe: 'agentCard', status: 'fail', detail: `${target} returned HTTP ${httpStatus}` };
}

/**
 * Hermes auth probe (`POST {origin}/` with the benign tasks/get). Distinguishes "token
 * refused" from "got past the auth wall" — any non-auth JSONRPC answer proves the
 * request was admitted.
 */
export function classifyHermesAuthProbe(input: {
  httpStatus: number;
  body: unknown;
  target: string;
}): HarnessProbeResult {
  const { httpStatus, body, target } = input;
  if (httpStatus === 401 || httpStatus === 403) {
    return { probe: 'auth', status: 'fail', detail: `${target} refused the API token (HTTP ${httpStatus})` };
  }
  if (isJsonObject(body) && isJsonObject(body.error)) {
    const code = (body.error as { code?: unknown }).code;
    if (code === HERMES_JSONRPC_UNAUTHORIZED) {
      return { probe: 'auth', status: 'fail', detail: `${target} refused the API token (JSONRPC -32050)` };
    }
    return { probe: 'auth', status: 'ok', detail: `${target} admitted the request (token accepted)` };
  }
  if (isJsonObject(body) && 'result' in body) {
    return { probe: 'auth', status: 'ok', detail: `${target} admitted the request (token accepted)` };
  }
  // Any other shape (non-JSONRPC body, odd status) is unexpected but not proof of refusal.
  return { probe: 'auth', status: 'warn', detail: `${target} answered HTTP ${httpStatus} with an unexpected response` };
}

/** OpenCode probe (`GET {origin}/skill` — measured surface on opencode 1.18.35). */
export function classifyOpencodeProbe(input: {
  httpStatus: number;
  target: string;
}): HarnessProbeResult {
  const { httpStatus, target } = input;
  if (httpStatus >= 200 && httpStatus < 300) {
    return { probe: 'auth', status: 'ok', detail: `${target} reachable and authenticated` };
  }
  if (httpStatus === 401 || httpStatus === 403) {
    return { probe: 'auth', status: 'fail', detail: `${target} refused the credentials (HTTP ${httpStatus})` };
  }
  return { probe: 'auth', status: 'warn', detail: `${target} reachable but returned HTTP ${httpStatus}` };
}

/** Command binds: we only check the executable exists — never run the operator's command. */
export function classifyExecutableProbe(input: {
  command: string;
  found: boolean;
}): HarnessProbeResult {
  const executable = input.command.trim().split(/\s+/)[0] ?? '';
  if (input.found) {
    return {
      probe: 'executable',
      status: 'ok',
      detail: `Executable '${executable}' found. Command binds are spawned at wake time — the harness itself is not started by this test.`,
    };
  }
  return {
    probe: 'executable',
    status: 'fail',
    detail: `Executable '${executable}' not found on the server's PATH — the wake would fail to spawn.`,
  };
}

/**
 * Return leg: the callback surface the harness phones home to. An unauthenticated probe
 * is EXPECTED to be refused (401) — that proves both reachability and the gate.
 */
export function classifyCallbackProbe(input: {
  httpStatus: number;
  target: string;
}): HarnessProbeResult {
  const { httpStatus, target } = input;
  if (httpStatus === 401 || httpStatus === 403) {
    return { probe: 'callback', status: 'ok', detail: `${target} reachable and gated (HTTP ${httpStatus})` };
  }
  if (httpStatus === 404) {
    return { probe: 'callback', status: 'warn', detail: `${target} reachable, but the callback endpoint was not found — check the callback origin` };
  }
  if (httpStatus >= 200 && httpStatus < 300) {
    return { probe: 'callback', status: 'warn', detail: `${target} answered HTTP ${httpStatus} without a token — unexpected, but reachable` };
  }
  return { probe: 'callback', status: 'fail', detail: `${target} returned HTTP ${httpStatus}` };
}
