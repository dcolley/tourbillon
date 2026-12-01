/**
 * TB-HOTFIX-REDACT: the ONE redactor for technical text that may echo secrets.
 *
 * Why: task-progress notices (started / done / waiting_on_user / failed) interpolate
 * scheduler-provided `title` and `detail` straight into persisted signal contents, and the
 * web notice path prints them for every stage. A provider error string that echoes a key,
 * a token, or a URL userinfo password used to be stored, replayed by history GET, and
 * printed in SSR HTML verbatim.
 *
 * Rules (contract §2/§4):
 *  - redact FIRST, clamp LAST (M14: a secret past the cap must not survive as a prefix);
 *  - technical text is capped at TECHNICAL_MAX_CHARS with a visible truncation marker
 *    (same constant spirit as #364 TECHNICAL_MAX_CHARS);
 *  - non-secret tokens must survive (M11): `ECONNREFUSED`, `exit 137`, free-form asks,
 *    `reply here`, task titles — the redactor only ever removes secret material.
 *
 * Fixtures are synthetic only. This module must never log what it redacted.
 */

/** Cap for redacted technical text (toggle body, persisted technical field). */
export const TECHNICAL_MAX_CHARS = 2000;

/** Marker appended when technical text was clamped. */
export const TRUNCATION_MARKER = '…[truncated]';

/** Placeholder substituted for every secret match. */
const REDACTED = '[redacted]';

/**
 * Secret shapes (contract §4 F1–F9 + SHOULD-4 Slack tokens). Each rule is anchored so
 * ordinary words are never eaten (e.g. `(?<![A-Za-z0-9])sk-` never matches inside "task-…").
 *
 * TB-370-FIX1: every rule carries a cheap literal PROBE (substring pre-filter). A rule runs
 * only when its probe is present in the text — the shapes all require their anchor literal
 * (`sk-`, `ghp_`, `AKIA`, `eyJ`, `Bearer`, `://`, `=`, `xox`, `.`, `local`), so a missed
 * probe can never hide a match. This keeps the 1 MB hostile-input cell (well under 200 ms,
 * apps/web/lib/agui/failure-marker-364.test.ts) inside budget even while the CI harness
 * runs its files concurrently — 11 full regex scans over 1 MB blew the 200 ms budget under
 * load (measured 204.5 ms); probe-skipped rules cost ~0.1 ms per scan each.
 */
type SecretRule = { probe: readonly string[]; re: RegExp; ciProbe?: true; f8?: undefined } | { f8: true; probe?: undefined; re?: undefined };

/**
 * F8 URL userinfo rules (scheme://user:PASSWORD@host — the hostname may stay).
 * TB-370-FIX1 (two layers):
 *  1. the scheme / userinfo-prefix quantifiers are BOUNDED ({0,64}/{0,255}, above any real
 *     scheme or user length) so no unbounded run drives quadratic backtracking;
 *  2. they are RUN ONLY INSIDE '://'-WINDOWED SLICES (redactUrlCredentials below): applied
 *     to the whole string, even the bounded prefix costs ~65 probes per character, and the
 *     1 MB hostile-input cell (apps/web/lib/agui/failure-marker-364.test.ts, "well under
 *     200 ms") measured ~81 ms for this pair alone on a 500k-char scheme-charset run —
 *     the harness-wide budget blew (204.5 ms) while CI runs its files concurrently.
 */
const F8_WITH_AT = /([A-Za-z][A-Za-z0-9+.-]{0,64}:\/\/[^\s/@:]{0,255}:)[^\s@]+@/g;
const F8_NO_AT = /([A-Za-z][A-Za-z0-9+.-]{0,64}:\/\/[^\s/@:]{0,255}:)[^\s,;"'`@)\]}]+/g;
const f8Keep = (match: string, prefix: string) => (match.endsWith('@') ? `${prefix}***@` : `${prefix}***`);

/** Replace F8 matches inside windows around each '://'; every other byte passes through verbatim. */
function redactUrlCredentials(text: string): string {
  if (!text.includes('://')) return text;
  const WS = /\s/g;
  let out = '';
  let pos = 0;
  for (;;) {
    const at = text.indexOf('://', pos);
    if (at < 0) {
      out += text.slice(pos);
      break;
    }
    // Whitespace-bounded token containing this '://' (both F8 rules are \s-free inside).
    WS.lastIndex = at + 3;
    const ws = WS.exec(text);
    const end = ws ? ws.index : text.length;
    // Scheme charset run before '://' — bounded by the rule's {0,64} anyway.
    let start = at;
    const lo = Math.max(0, at - 64);
    while (start > lo && /[A-Za-z0-9+.-]/.test(text[start - 1])) start--;
    const seg = text.slice(start, end);
    out += text.slice(pos, start) + seg.replace(F8_WITH_AT, f8Keep).replace(F8_NO_AT, f8Keep);
    pos = end;
  }
  return out;
}

const SECRET_RULES: ReadonlyArray<SecretRule> = [
  // F1/F2: OpenAI-style keys incl. sk-… and sk-proj-…
  { probe: ['sk-'], re: /(?<![A-Za-z0-9])sk-[A-Za-z0-9_-]{8,}/g },
  // F3/F4: GitHub tokens.
  { probe: ['ghp_', 'github_pat_'], re: /(?<![A-Za-z0-9])(?:ghp_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{10,})/g },
  // F6: AWS access key ids.
  { probe: ['AKIA'], re: /(?<![A-Za-z0-9])AKIA[A-Z0-9]{12,}/g },
  // F7: JWTs (three base64url segments; the header always starts with eyJ).
  { probe: ['eyJ'], re: /eyJ[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+/g },
  // F5: Bearer values.
  { probe: ['Bearer'], re: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/g },
  // F8 (URL userinfo + truncation-safe): run via redactUrlCredentials at this point of the
  // pipeline ('://'-windowed), preserving the historical rule ORDER (after F5, before F9).
  { f8: true },
  // F9: ENV/query key=value lines whose key names a credential (underscores allowed).
  // TB-370-FIX1 (A26 seed): case-INsensitive — provider/engine echoes commonly print
  // lowercase `api_key=…`, `token=…`; the credential name (any case) is kept, the value goes.
  // TB-370-FIX2 (A45/M76): the key PREFIX before the credential word is optional, so the
  // bare forms `?key=<v>` / `&key=<v>` drop ordinary (low-entropy) values too — the value
  // is redacted on shape, never on entropy.
  // TB-370-FIX3 (MUST-1 / M77): the skip-check skips ONLY when the WHOLE value is the
  // placeholder (plus optional trailing punctuation). The 9290096 form `(?!\[redacted\])`
  // matched a mere PREFIX, so when F1/F3/F6 had already redacted the head of a value
  // (`API_KEY=<sk-…>.tailsecret123`) F9 skipped and the secret TAIL survived — a
  // regression against main b110a49. `[.,;:!?)]*` keeps an already-clean `KEY=[redacted].`
  // idempotent (M63 stays green); any further word characters re-trigger the rule.
  { probe: ['='], re: /\b([A-Za-z0-9_]*(?:KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL)[A-Za-z0-9_]*)=(?!\[redacted\][.,;:!?)]*(?:\s|$))(\S+)/gi },
  // TB-370-FIX2 (A45/M76): colon-header form `x-api-key: ***>` — the name stays, the value goes.
  // TB-370-FIX3 (MUST-2): the rule is /i, so the PROBE is tested against a lowercased copy
  // (the fixed-set probes `X-Api-Key`/`X-API-KEY` missed the common `X-API-Key:` casing —
  // an A26/A45 leak class). S3: the same ciProbe applies to the /i hostname rules below.
  { probe: ['x-api-key'], ciProbe: true, re: /\b(x-api-key[ \t]*:[ \t]*)(?!\[redacted\][.,;:!?)]*(?:\s|$))\S+/gi },
  // SHOULD-4: Slack tokens.
  { probe: ['xox'], re: /(?<![A-Za-z0-9])xox[abprs]-[A-Za-z0-9-]{10,}/g },
  // SHOULD-1: private / loopback addresses and .local hostnames in technical text.
  { probe: ['.'], re: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3})\b/g },
  // TB-370-FIX1: bounded label repetition (a hostname is ≤253 chars) — same linear-time
  // guard as F8: an unbounded `(?:[A-Za-z0-9-]+\.)+` backtracks quadratically on a long
  // dot-separated run without a trailing "local".
  { probe: ['local'], re: /\b(?:[A-Za-z0-9-]{1,63}\.){1,128}local\b/g },
  // TB-370-FIX2 (A44/M75, contract rev4): the remaining internal endpoints —
  // localhost, IPv6 loopback / link-local / ULA, cloud-metadata IP, internal DNS names.
  // TB-370-FIX3 (S3): the hostname probes are case-insensitive like their /i rules, and
  // the IPv6 ULA/link-local classes gained /i so uppercase hex (FD12::, FE80::1) is caught.
  { probe: ['localhost'], ciProbe: true, re: /\blocalhost\b/gi },
  { probe: ['::1'], re: /(?<![0-9A-Fa-f:.])::1(?::[0-9A-Fa-f]{1,4})*(?![0-9A-Fa-f:.])/g },
  { probe: ['169.254.'], re: /\b169\.254\.\d{1,3}\.\d{1,3}\b/g },
  // fc00::/7 (ULA): first hextet fc00–ffff rendered as f + c/d + ≤3 hex digits.
  { probe: [':'], re: /(?<![0-9A-Fa-f:.])f[cd][0-9A-Fa-f]{0,3}(?::[0-9A-Fa-f]{0,4})+(?:[.%][0-9A-Za-z]+)?(?![0-9A-Za-z:])/gi },
  // fe80::/10 (link-local): first hextet fe80–febf.
  { probe: [':'], re: /(?<![0-9A-Fa-f:.])fe[89ab][0-9A-Fa-f](?::[0-9A-Fa-f]{0,4})+(?:[.%][0-9A-Za-z]+)?(?![0-9A-Za-z:])/gi },
  { probe: ['host.docker.internal'], ciProbe: true, re: /\bhost\.docker\.internal\b/gi },
  { probe: ['metadata.google.internal'], ciProbe: true, re: /\bmetadata\.google\.internal\b/gi },
  { probe: ['ec2.internal'], ciProbe: true, re: /\b(?:[A-Za-z0-9-]{1,63}\.){1,128}ec2\.internal\b/gi },
];

/**
 * SHOULD-3: known-secret VALUES (e.g. a company registered secret) that no shape rule
 * covers. Hosts register them at boot; the redactor scrubs every occurrence. Values are
 * held in module scope only and are never echoed back.
 */
let knownSecretValues: string[] = [];

/** Register exact secret values to scrub from every redacted string (SHOULD-3). */
export function registerKnownSecrets(values: Iterable<string>): void {
  for (const v of values) {
    const trimmed = typeof v === 'string' ? v.trim() : '';
    if (trimmed.length >= 6 && !knownSecretValues.includes(trimmed)) knownSecretValues.push(trimmed);
  }
}

/** Test/host hook: forget all registered known-secret values. */
export function clearKnownSecrets(): void {
  knownSecretValues = [];
}

/**
 * Secret substitution only. Does not clamp. `redactErrorText` clamps technical
 * notices to TECHNICAL_MAX_CHARS; a stored task result uses this and its own cap
 * (PTTP-4, about 8000) so a long result is not cut to 2000.
 */
export function redactSecrets(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  let out = text;
  // TB-370-FIX3 (MUST-2/S3): lazily built lowercased copy for the case-insensitive probes.
  let lower: string | undefined;
  for (const rule of SECRET_RULES) {
    // F8 pair: windowed scan (TB-370-FIX1) — never walks non-URL runs.
    if (rule.f8) {
      out = redactUrlCredentials(out);
      continue;
    }
    const { probe, re } = rule;
    // Cheap probe pre-filter (TB-370-FIX1): the shape requires its anchor literal, so a
    // rule whose probe is absent can never match. Reset shared /g lastIndex safety:
    // replace() ignores lastIndex, rules are safe.
    // TB-370-FIX3 (MUST-2/S3): a `ciProbe` rule's regex is /i, so the probe must be
    // case-insensitive too — tested against ONE lowercased copy per call (built lazily).
    const hay = rule.ciProbe ? (lower ??= out.toLowerCase()) : out;
    if (!probe.some((p) => hay.includes(p))) continue;
    out = out.replace(re, (match, ...groups) => {
      // F8 keeps its scheme://user: prefix; every other rule replaces whole.
      if (typeof groups[0] === 'string' && groups[0].endsWith(':') && /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(groups[0])) {
        // Keep the '@' only when the match actually consumed one (the truncation-safe
        // variant of the rule ends at whitespace without it).
        return match.endsWith('@') ? `${groups[0]}***@` : `${groups[0]}***`;
      }
      // F9 keeps the ENV key name (any case — TB-370-FIX1).
      if (typeof groups[0] === 'string' && /^[A-Za-z][A-Za-z0-9_]*$/.test(groups[0])) {
        return `${groups[0]}=${REDACTED}`;
      }
      // TB-370-FIX2 (A45/M76): x-api-key header form keeps the header name + colon.
      if (typeof groups[0] === 'string' && /^x-api-key[ \t]*:/i.test(groups[0])) {
        return `${groups[0]}${REDACTED}`;
      }
      return REDACTED;
    });
  }
  for (const known of knownSecretValues) {
    if (out.includes(known)) out = out.split(known).join(REDACTED);
  }
  return out;
}

/**
 * RB-4 (rev3) margin: the input window handed to the redactor extends this many
 * characters PAST the cap, so a secret straddling the cut is seen in full and
 * replaced BEFORE the cut is taken. Must exceed the longest secret shape.
 */
export const REDACT_MARGIN_CHARS = 1024;

/**
 * RB-4 (rev3): bound the input with a margin, REDACT, THEN cut —
 * `clamp(redact(raw.slice(0, cap + margin)), cap)`. Registered known-secret values
 * are matched on the margined window, so nothing that was redacted can have its
 * prefix restored by the cut (the old slice-first order let a straddling key leak
 * below the rule's minimum length).
 */
export function redactThenClamp(text: string, cap: number, margin: number = REDACT_MARGIN_CHARS): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  // MUST-M2: when the text extends past the window, a secret STRADDLING the window end
  // is cut mid-token — redaction cannot match the truncated prefix and the later clamp
  // would expose it. Drop the trailing non-whitespace run of the window first: a token
  // that cannot be redacted cannot be kept.
  const end = cap + margin;
  let window = text.slice(0, end);
  if (text.length > end && !/\s/.test(text[end])) window = window.replace(/\S+$/, '');
  const bounded = redactSecrets(window);
  return bounded.length > cap ? bounded.slice(0, cap) : bounded;
}

/**
 * Redact secret material from technical text, THEN clamp to TECHNICAL_MAX_CHARS.
 * Never blanks ordinary text: a string without secret material passes through unchanged
 * apart from the cap (MUST-7 / M11).
 */
export function redactErrorText(text: string): string {
  const out = redactSecrets(text);
  if (out.length > TECHNICAL_MAX_CHARS) {
    return `${out.slice(0, TECHNICAL_MAX_CHARS)}${TRUNCATION_MARKER}`;
  }
  return out;
}

/** Model-directed instruction lines that must never reach the human-visible notice (MUST-2). */
const NOTICE_DIRECTIVE_TRIGGERS: ReadonlyArray<RegExp> = [
  /Tell the human/i,
  /do NOT present/i,
  /offer a retry \(resume re-queues it\)/i,
  /Ask them for exactly that/i,
];

function isDirectiveClause(clause: string): boolean {
  return NOTICE_DIRECTIVE_TRIGGERS.some((re) => re.test(clause));
}

/**
 * Strip model-directed instructions from a notice line while keeping the human-facing
 * content (the exact ask, the "reply here" hint, the failure reason). Applied per
 * sentence; a triggered sentence is dropped clause-by-clause so sibling clauses that the
 * human needs ("they can reply here") survive (TB-363 A2 / MUST-7).
 */
export function stripNoticeDirectives(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return '';
  const sentences = text.split(/(?<=[.!?])\s+/);
  const kept: string[] = [];
  for (const sentence of sentences) {
    if (!isDirectiveClause(sentence)) {
      kept.push(sentence);
      continue;
    }
    const clauses = sentence
      .split(/;\s*|\s+—\s+/)
      .map((c) => c.trim())
      .filter((c) => c.length > 0 && !isDirectiveClause(c));
    if (clauses.length > 0) kept.push(clauses.join('; '));
  }
  return kept.join(' ').trim();
}
