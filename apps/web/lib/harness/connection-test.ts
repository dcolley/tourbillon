/**
 * #281 — Connection test engine (web side).
 *
 * Performs the actual network/spawn probes for an external-harness bind and hands every
 * answer to the shared classifiers (`@tourbillon/shared/harness-connect-test`) so the
 * interpretation stays unit-testable. Advisory only: results never gate a save.
 *
 * Benign by construction:
 * - never sends A2A `message/send` (that would dispatch real work),
 * - never spawns the operator's bind command (only `command -v` on the executable name),
 * - never echoes a token value back in a result.
 */
import { spawn } from 'node:child_process';
import {
  HARNESS_PROBE_MAX_BODY_BYTES,
  HARNESS_PROBE_TIMEOUT_MS,
  buildHarnessConnectTaskGetRequest,
  classifyAgentCardProbe,
  classifyCallbackProbe,
  classifyExecutableProbe,
  classifyHermesAuthProbe,
  classifyOpencodeProbe,
  classifyUnreachable,
  harnessBindHttpOrigin,
  type AnyHarnessBind,
  type HarnessProbeName,
  type HarnessProbeResult,
} from '@tourbillon/shared/harness-connect-test';
import {
  HERMES_CALLBACK_PATHS,
  deriveHermesCallbackBaseUrl,
  hermesHarnessBindSchema,
} from '@tourbillon/shared/hermes-harness';
import {
  OPENCODE_CALLBACK_PATHS,
  deriveOpencodeCallbackBaseUrl,
  opencodeHarnessBindSchema,
} from '@tourbillon/shared/opencode-harness';

export type { HarnessProbeResult, HarnessProbeStatus } from '@tourbillon/shared/harness-connect-test';

/** Minimal fetch shape the engine needs — tests inject a fake without sockets. */
export interface ProbeFetchResponse {
  status: number;
  text: () => Promise<string>;
}

export interface ProbeFetchInit {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  timeoutMs: number;
}

export type ProbeFetch = (url: string, init: ProbeFetchInit) => Promise<ProbeFetchResponse>;
export type CheckExecutable = (executable: string) => Promise<boolean>;

export interface HarnessConnectTestDeps {
  fetchImpl?: ProbeFetch;
  checkExecutable?: CheckExecutable;
}

export interface HarnessConnectionTestOutcome {
  results: HarnessProbeResult[];
}

/** Only plain http(s) URLs without embedded credentials are probeable. */
function safeHttpOrigin(origin: string): string | null {
  try {
    const u = new URL(origin);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    return u.origin;
  } catch {
    return null;
  }
}

async function defaultFetch(url: string, init: ProbeFetchInit): Promise<ProbeFetchResponse> {
  const res = await fetch(url, {
    method: init.method ?? 'GET',
    headers: init.headers,
    body: init.body,
    redirect: 'manual',
    signal: AbortSignal.timeout(init.timeoutMs),
  });
  const text = await readCapped(res);
  return { status: res.status, text: async () => text };
}

/** Read at most HARNESS_PROBE_MAX_BODY_BYTES from a response body. */
async function readCapped(res: Response): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let received = 0;
  let out = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      received += value.byteLength;
      out += decoder.decode(value, { stream: true });
      if (received >= HARNESS_PROBE_MAX_BODY_BYTES) {
        await reader.cancel().catch(() => undefined);
        break;
      }
    }
  }
  return out;
}

/**
 * Executable presence only: `sh -lc 'command -v -- "$1"' probe <exe>`. The executable
 * name is whitelisted to safe path characters and passed as a positional parameter, so
 * it can never be interpolated into the script. The operator's command is never spawned.
 */
const EXECUTABLE_NAME_RE = /^[A-Za-z0-9._/@+-]+$/;

const defaultCheckExecutable: CheckExecutable = (executable) =>
  new Promise((resolve) => {
    if (!EXECUTABLE_NAME_RE.test(executable)) return resolve(false);
    const child = spawn(
      '/bin/sh',
      ['-lc', 'command -v -- "$1" >/dev/null 2>&1', 'tourbillon-probe', executable],
      { stdio: 'ignore' },
    );
    child.on('close', (code) => resolve(code === 0));
    child.on('error', () => resolve(false));
  });

function parseJsonSafe(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function probeAgentCard(origin: string, token: string, fetchImpl: ProbeFetch): Promise<HarnessProbeResult> {
  const target = `${origin}/.well-known/agent.json`;
  try {
    const res = await fetchImpl(target, {
      timeoutMs: HARNESS_PROBE_TIMEOUT_MS,
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    });
    const card = res.status >= 200 && res.status < 300 ? parseJsonSafe(await res.text()) : null;
    return classifyAgentCardProbe({ httpStatus: res.status, card, target });
  } catch (err) {
    return classifyUnreachable(err, target, 'agentCard');
  }
}

async function probeHermesAuth(origin: string, token: string, fetchImpl: ProbeFetch): Promise<HarnessProbeResult> {
  const target = origin;
  try {
    const res = await fetchImpl(`${origin}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(buildHarnessConnectTaskGetRequest('tourbillon-connect-test')),
      timeoutMs: HARNESS_PROBE_TIMEOUT_MS,
    });
    const body = parseJsonSafe(await res.text());
    return classifyHermesAuthProbe({ httpStatus: res.status, body, target });
  } catch (err) {
    return classifyUnreachable(err, target, 'auth');
  }
}

async function probeOpencode(origin: string, token: string, fetchImpl: ProbeFetch): Promise<HarnessProbeResult> {
  const target = `${origin}/skill`;
  try {
    const res = await fetchImpl(target, {
      timeoutMs: HARNESS_PROBE_TIMEOUT_MS,
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
    });
    return classifyOpencodeProbe({ httpStatus: res.status, target });
  } catch (err) {
    return classifyUnreachable(err, target, 'auth');
  }
}

/**
 * Return leg: the callback surface must be reachable *from the harness's vantage*, which
 * this host can only approximate — so we check the Tourbillon origin answers and gates
 * unauthenticated requests (401 = reachable and gated = ok).
 */
async function probeCallback(callbackOrigin: string, fetchImpl: ProbeFetch): Promise<HarnessProbeResult> {
  const safe = safeHttpOrigin(callbackOrigin);
  if (!safe) {
    return { probe: 'callback', status: 'fail', detail: `Callback origin '${callbackOrigin}' is not a plain http(s) origin.` };
  }
  const target = `${safe}${HERMES_CALLBACK_PATHS.toolsList}`;
  try {
    const res = await fetchImpl(target, { timeoutMs: HARNESS_PROBE_TIMEOUT_MS });
    return classifyCallbackProbe({ httpStatus: res.status, target });
  } catch (err) {
    return classifyUnreachable(err, target, 'callback');
  }
}

export interface TestHarnessConnectionOptions {
  /** Token typed into a draft form; wins over the bind's stored token for this run only. */
  tokenOverride?: string;
  deps?: HarnessConnectTestDeps;
}

/**
 * Probe a (possibly draft, not-yet-saved) harness bind. Never reads or writes the DB —
 * callers resolve stored binds/tokens and pass the raw jsonb value in.
 */
export async function testHarnessConnection(
  rawBind: unknown,
  options: TestHarnessConnectionOptions = {},
): Promise<HarnessConnectionTestOutcome> {
  const deps = options.deps ?? {};
  const fetchImpl = deps.fetchImpl ?? defaultFetch;
  const checkExecutable = deps.checkExecutable ?? defaultCheckExecutable;

  const kind = rawBind && typeof rawBind === 'object' ? (rawBind as { harness?: unknown }).harness : undefined;
  const schema = kind === 'hermes' ? hermesHarnessBindSchema : kind === 'opencode' ? opencodeHarnessBindSchema : null;
  if (!schema) {
    return { results: [{ probe: 'config', status: 'fail', detail: 'Harness must be Hermes or OpenCode.' }] };
  }
  const parsed = schema.safeParse(rawBind);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    return { results: [{ probe: 'config', status: 'fail', detail: first ? `${first.path.join('.')}: ${first.message}` : 'Invalid harness bind.' }] };
  }
  const bind = parsed.data as AnyHarnessBind;
  const token = options.tokenOverride?.trim() || bind.apiToken?.trim() || '';
  const results: HarnessProbeResult[] = [];

  const rawOrigin = harnessBindHttpOrigin(bind);
  if (rawOrigin) {
    const origin = safeHttpOrigin(rawOrigin);
    if (!origin) {
      results.push({
        probe: 'config',
        status: 'fail',
        detail: `Endpoint '${String(rawOrigin)}' must be a plain http(s) URL without embedded credentials.`,
      });
    } else if (bind.harness === 'hermes') {
      results.push(await probeAgentCard(origin, token, fetchImpl));
      if (token) results.push(await probeHermesAuth(origin, token, fetchImpl));
      else results.push({ probe: 'auth', status: 'skipped', detail: 'No API token configured — token check skipped.' });
    } else {
      results.push(await probeOpencode(origin, token, fetchImpl));
    }
  }

  if (bind.command) {
    const executable = bind.command.trim().split(/\s+/)[0] ?? '';
    const found = await checkExecutable(executable);
    results.push(classifyExecutableProbe({ command: bind.command, found }));
  }

  const callbackOrigin =
    bind.harness === 'hermes'
      ? deriveHermesCallbackBaseUrl(bind.callbackBaseUrl)
      : deriveOpencodeCallbackBaseUrl(bind.callbackBaseUrl);
  results.push(await probeCallback(callbackOrigin, fetchImpl));

  return { results };
}

/** Re-exported so the server action can validate FormData → bind shape without duplication. */
export const HARNESS_BIND_SCHEMAS = { hermes: hermesHarnessBindSchema, opencode: opencodeHarnessBindSchema } as const;
export { OPENCODE_CALLBACK_PATHS };
