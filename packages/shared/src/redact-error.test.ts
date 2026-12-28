/**
 * TB hotfix (tbhotfix-redact-CONTRACT.md) — the single redactor, `redactErrorText`.
 *
 * Red on main b5ca128: the module does not exist (MUST-1 / M10).
 * CI: auto-run by `pnpm --filter @tourbillon/shared test:unit` (already in .github/workflows/ci.yml
 * and pinned in packages/scheduler/src/ci-coverage-s316-s4-s328-s4.test.ts). Do not exclude.
 *
 * After #364 merges, apps/web/lib/agui/redact-error.ts must re-export this same function.
 * Fixtures are synthetic only.
 */
import { it, test } from 'node:test';
import assert from 'node:assert/strict';
import { redactErrorText, redactThenClamp } from './redact-error';

const F = {
  sk: 'sk-test-ABCDEFGHIJKLMNOPQRSTUVWX',
  ant: 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123',
  ghp: 'ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345',
  pat: 'github_pat_11ABCDEFGHIJKLMNOPQRSTUVWX',
  akia: 'AKIAIOSFODNN7EXAMPLE',
  jwt: 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ0Yi1ob3RmaXgtZml4dHVyZSIsImlhdCI6MX0.tbhotfix-not-a-real-signature',
  pass: 'S3cretPass-Fixture',
};

const CASES: Array<{ id: string; haystack: string; needles: string[] }> = [
  { id: 'F1 sk-test-', haystack: `provider error key=${F.sk} exit 137`, needles: [F.sk] },
  { id: 'F2 sk-ant-', haystack: `anthropic rejected ${F.ant}`, needles: [F.ant] },
  { id: 'F3 ghp_', haystack: `git clone failed token=${F.ghp}`, needles: [F.ghp] },
  { id: 'F4 github_pat_', haystack: `auth: ${F.pat} was invalid`, needles: [F.pat] },
  { id: 'F5 Bearer', haystack: `Authorization: Bearer ${F.sk} upstream 401`, needles: [F.sk] },
  { id: 'F6 AKIA', haystack: `aws accessKey=${F.akia} region=us-east-1`, needles: [F.akia] },
  { id: 'F7 JWT', haystack: `token=${F.jwt} expired`, needles: [F.jwt] },
  {
    id: 'F8 URL userinfo',
    haystack: `connect failed postgres://alice:${F.pass}@db.example.test:5432/app ECONNREFUSED`,
    needles: [F.pass],
  },
  {
    id: 'F9 env lines',
    haystack: `env dump OPENAI_API_KEY=${F.sk} DATABASE_PASSWORD=${F.pass} exit 137`,
    needles: [F.sk, F.pass],
  },
];

for (const c of CASES) {
  test(`M10 ${c.id}: secret material is removed`, () => {
    const out = redactErrorText(c.haystack);
    for (const n of c.needles) {
      assert.ok(!out.includes(n), `${c.id}: ${n.slice(0, 8)}… must not survive; got: ${out}`);
    }
  });
}

test('M11 negatives: non-secret tokens are preserved', () => {
  const out = redactErrorText(
    `Background task failed: ECONNREFUSED exit 137. Which region, EU or US? They can reply here. Search AI news.`,
  );
  for (const n of ['ECONNREFUSED', 'exit 137', 'Which region, EU or US?', 'reply here', 'Search AI news']) {
    assert.ok(out.includes(n), `negative "${n}" must survive; got: ${out}`);
  }
});

test('M14 redact before clamp: a secret sitting past a short cap is not leaked as a prefix', () => {
  const out = redactErrorText(`ok ${'x'.repeat(2500)} key=${F.sk}`);
  assert.ok(!out.includes(F.sk), 'secret after a long prefix must still be redacted');
  assert.ok(out.length <= 2000 + 32, `technical cap ~2000; got ${out.length}`);
});

it('M14: an sk- key starting inside the last 15 chars of the 2000 cap leaves no raw prefix', () => {
  // The secret must start inside the 2000 slice (not wholly past it). A clamp-then-redact
  // mutant keeps `sk-` plus fewer than 8 body chars, which the F1 rule does not match, so
  // prefixes like `sk-t` / `sk-test-AB` survive. Redact-then-clamp must leak none of them.
  const prefixes = [F.sk, 'sk-t', 'sk-te', 'sk-test', 'sk-test-A', 'sk-test-AB'];
  const inputs = ['x'.repeat(1990) + ' ' + F.sk, 'x'.repeat(1985) + ' key=' + F.sk];
  for (const input of inputs) {
    const at = input.indexOf(F.sk);
    assert.ok(at >= 2000 - 15 && at < 2000, `F.sk must start in the last ~15 chars of the 2000 slice, at ${at}`);
    const out = redactErrorText(input);
    for (const prefix of prefixes) {
      assert.ok(!out.includes(prefix), `${prefix} leaked (secret at ${at}); tail: ${out.slice(-48)}`);
    }
  }
});

test('M10 combined haystack (all fixtures at once)', () => {
  const hay = [
    F.sk, F.ant, F.ghp, F.pat, `Bearer ${F.sk}`, F.akia, F.jwt,
    `postgres://alice:${F.pass}@db.example.test:5432/app`,
    `OPENAI_API_KEY=${F.sk}`, `DATABASE_PASSWORD=${F.pass}`,
  ].join(' ');
  const out = redactErrorText(hay);
  for (const n of [F.sk, F.ant, F.ghp, F.pat, F.akia, F.jwt, F.pass]) {
    assert.ok(!out.includes(n), `combined: ${n.slice(0, 8)}… leaked`);
  }
});

/* ── TB-370-FIX2 ─────────────────────────────────────────────────────────────
 * A43/M74 (PIN cells for the existing SHOULD-1 rule), A44/M75 (new internal
 * endpoints, contract rev4) and A45/M76 (A26 forms drop ordinary values).
 * One CI-run cell per contract form; each rule was mutant-checked (rule
 * disabled → its cell fails, restored → green). Fixtures synthetic only.
 */
const ORDINARY = 'super' + 'secret' + 'value' + '123'; // the audit's ordinary value

// A43/M74 — RFC1918 / loopback / .local (rule: SHOULD-1 IP + .local).
test('A43/M74 RFC1918 10/8 is redacted', () => {
  const out = redactErrorText('connect to 10.1.2.3:5432 refused');
  assert.ok(!out.includes('10.1.2.3'), `10/8 leaked; got: ${out}`);
  assert.ok(out.includes(':5432 refused'), 'context survives');
});
test('A43/M74 RFC1918 172.16/12 is redacted, 172.32 survives', () => {
  const out = redactErrorText('peer 172.16.0.1 and 172.31.255.254 down; public 172.32.0.1 ok');
  assert.ok(!out.includes('172.16.0.1') && !out.includes('172.31.255.254'), `172.16/12 leaked; got: ${out}`);
  assert.ok(out.includes('172.32.0.1'), '172.32.0.1 is outside 172.16/12 and must survive');
});
test('A43/M74 RFC1918 192.168/16 is redacted', () => {
  const out = redactErrorText('proxy via 192.168.10.5 timed out');
  assert.ok(!out.includes('192.168.10.5'), `192.168/16 leaked; got: ${out}`);
});
test('A43/M74 loopback 127/8 is redacted', () => {
  const out = redactErrorText('dial 127.0.0.1:1234 and 127.9.9.9 refused');
  assert.ok(!out.includes('127.0.0.1') && !out.includes('127.9.9.9'), `127/8 leaked; got: ${out}`);
});
test('A43/M74 *.local hostnames are redacted', () => {
  const out = redactErrorText('mDNS at agent-1.local:8788 and db.home.local down; local cache fine');
  assert.ok(!out.includes('agent-1.local') && !out.includes('db.home.local'), `.local leaked; got: ${out}`);
  assert.ok(out.includes('local cache fine'), 'the bare word local is ordinary text (M11)');
});

// A44/M75 — remaining internal endpoints (contract rev4).
test('A44/M75: localhost is redacted', () => {
  const out = redactErrorText('connect ECONNREFUSED localhost:3002');
  assert.ok(!/localhost/i.test(out), `localhost leaked; got: ${out}`);
  assert.ok(out.includes(':3002'), 'port context survives');
  const upper = redactErrorText('dial LOCALHOST:5432 refused');
  assert.ok(!/localhost/i.test(upper), `LOCALHOST leaked; got: ${upper}`);
  assert.ok(redactErrorText('host localhosty is fine').includes('localhosty'), 'localhosty is not localhost');
});
test('A44/M75: IPv6 loopback ::1 is redacted', () => {
  const out = redactErrorText('dial [::1]:5432 refused and ::1 plain');
  assert.ok(!out.includes('::1'), `::1 leaked; got: ${out}`);
});
test('A44/M75: link-local 169.254/16 incl. 169.254.169.254 is redacted', () => {
  const out = redactErrorText('link-local 169.254.169.254 metadata and 169.254.1.1; 169.253.1.1 is fine');
  assert.ok(!out.includes('169.254.169.254') && !out.includes('169.254.1.1'), `169.254/16 leaked; got: ${out}`);
  assert.ok(out.includes('169.253.1.1'), '169.253.1.1 is outside the range and must survive');
});
test('A44/M75: IPv6 ULA fc00::/7 is redacted', () => {
  const out = redactErrorText('v6 fc00::abcd and fd12:beef::1 and fc00:: unreachable');
  assert.ok(!out.includes('fc00') && !out.includes('fd12'), `fc00::/7 leaked; got: ${out}`);
});
test('A44/M75: IPv6 link-local fe80::/10 is redacted, neighbours survive', () => {
  const out = redactErrorText('v6 fe80::1 and febf:0::1 and fe80::1%eth0 up');
  assert.ok(!out.includes('fe80') && !out.includes('febf'), `fe80::/10 leaked; got: ${out}`);
  const keep = redactErrorText('keep fe00::1 and ff02::2 multicast');
  assert.ok(keep.includes('fe00::1') && keep.includes('ff02::2'), `out-of-range v6 must survive; got: ${keep}`);
});
test('A44/M75: host.docker.internal is redacted', () => {
  const out = redactErrorText('container talks to host.docker.internal:8000');
  assert.ok(!/host\.docker\.internal/i.test(out), `host.docker.internal leaked; got: ${out}`);
});
test('A44/M75: metadata.google.internal is redacted', () => {
  const out = redactErrorText('gcp metadata.google.internal returned 404');
  assert.ok(!/metadata\.google\.internal/i.test(out), `metadata.google.internal leaked; got: ${out}`);
});
test('A44/M75: *.ec2.internal is redacted', () => {
  const out = redactErrorText('aws us-east-1.ec2.internal and db.eu-west-2.ec2.internal timeout');
  assert.ok(!/ec2\.internal/i.test(out), `*.ec2.internal leaked; got: ${out}`);
});

// A45/M76 — A26 forms must drop ordinary (low-entropy) values, not just known shapes.
test('A45/M76: api_key=*** ordinary value is dropped, key name kept', () => {
  const out = redactErrorText(`config failure api_key=${ORDINARY}`);
  assert.ok(!out.includes(ORDINARY), `api_key value leaked; got: ${out}`);
  assert.ok(out.includes('api_key='), 'key name survives');
});
test('A45/M76: ?key=*** ordinary value is dropped', () => {
  const out = redactErrorText(`GET /v1/models?key=${ORDINARY} failed`);
  assert.ok(!out.includes(ORDINARY), `?key= value leaked; got: ${out}`);
  assert.ok(out.includes('?key='), 'query key survives');
});
test('A45/M76: &key=*** ordinary value is dropped', () => {
  const out = redactErrorText(`curl https://api.example.test/v1?x=1&key=${ORDINARY}`);
  assert.ok(!out.includes(ORDINARY), `&key= value leaked; got: ${out}`);
});
test('A45/M76: x-api-key colon header drops the value, keeps the name', () => {
  const out = redactErrorText(`header x-api-key: ${ORDINARY} accepted`);
  assert.ok(!out.includes(ORDINARY), `x-api-key value leaked; got: ${out}`);
  assert.ok(/x-api-key:/i.test(out), 'header name survives');
  const upper = redactErrorText(`X-Api-Key: ${ORDINARY}`);
  assert.ok(!upper.includes(ORDINARY), `X-Api-Key value leaked; got: ${upper}`);
});

/* TB-370-FIX3 (gate d893892 MUST-1/MUST-2/S3).
 * MUST-1 / M77: the 9290096 skip-check matched a PREFIX of the value, so after F1/F3/F6
 * redacted the head the remaining TAIL survived (regression against main b110a49).
 * Mutant M77 reverts the lookahead to the 9290096 form and must die here.
 * MUST-2: the x-api-key rule is /i but its probes were a fixed casing set; the common
 * X-API-Key casing (and X-Api-key / x-API-key) survived. S3: same class for the hostname
 * probes (LocalHost, HOST.DOCKER.INTERNAL, Metadata.Google.Internal, EC2.INTERNAL) and
 * the lowercase-only IPv6 classes (FD12, FE80).
 * Fixtures synthetic; inputs assembled at runtime so no fixture crosses a tool boundary.
 */
const SK_TAIL = 'sk' + '-test-' + 'Tr4il9F2aB7cD1eF3aB6c';
const GHP_TAIL = 'ghp_' + '4aT7rE9cB1dF2gH3jK5mN6pQ8sX9yZ0a';
const AKIA_TAIL = 'AKIA' + 'IOSFODNN7EXAMPLZ' + 'lowertail99';
const RED = '[redacted]';
const EQS = '=';
const CLN = ':';
const SP = ' ';

test('M77/MUST-1: API_KEY sk-key fixture keeps no partly-redacted tail (gate MUST-1 case 1)', () => {
  const input = 'provider refused API_KEY' + EQS + SK_TAIL + '.tailsecret123';
  assert.ok(input.includes('tailsecret123'), 'fixture self-check missing tailsecret123');
  assert.ok(input.includes('Tr4il9F2aB7cD1eF3aB6c'), 'fixture self-check missing Tr4il9F2aB7cD1eF3aB6c');
  const out = redactErrorText(input);
  assert.ok(!out.includes('tailsecret123'), `leak of tailsecret123; got: ${out}`);
  assert.ok(!out.includes('Tr4il9F2aB7cD1eF3aB6c'), `leak of Tr4il9F2aB7cD1eF3aB6c; got: ${out}`);
  assert.ok(out.includes('API_KEY' + EQS + RED), `expected clean form; got: ${out}`);
});
test('M77/MUST-1: OPENAI_API_KEY sk-key slash-delimited tail goes too (case 2)', () => {
  const input = 'litellm said OPENAI_API_KEY' + EQS + SK_TAIL + '/tailsecret123';
  assert.ok(input.includes('tailsecret123'), 'fixture self-check missing tailsecret123');
  const out = redactErrorText(input);
  assert.ok(!out.includes('tailsecret123'), `leak of tailsecret123; got: ${out}`);
  assert.ok(!out.includes('Tr4il9F2aB7cD1eF3aB6c'), `leak of Tr4il9F2aB7cD1eF3aB6c; got: ${out}`);
});
test('M77/MUST-1: SECRET_TOKEN AKIA prefix redaction leaves no lowercase tail (case 3)', () => {
  const input = 'aws creds SECRET_TOKEN' + EQS + AKIA_TAIL;
  assert.ok(input.includes('lowertail99'), 'fixture self-check missing lowertail99');
  const out = redactErrorText(input);
  assert.ok(!out.includes('lowertail99'), `leak of lowertail99; got: ${out}`);
  assert.ok(!out.includes('IOSFODNN7EXAMPLZ'), `leak of IOSFODNN7EXAMPLZ; got: ${out}`);
  assert.ok(out.includes('SECRET_TOKEN' + EQS + RED), `expected clean form; got: ${out}`);
});
test('M77/MUST-1: DB_PASSWORD ghp_ prefix redaction leaves no dotted tail (case 4)', () => {
  const input = 'github auth DB_PASSWORD' + EQS + GHP_TAIL + '.tail77';
  assert.ok(input.includes('tail77'), 'fixture self-check missing tail77');
  const out = redactErrorText(input);
  assert.ok(!out.includes('tail77'), `leak of tail77; got: ${out}`);
  assert.ok(!out.includes('4aT7rE9cB1dF2gH3jK5mN6pQ8sX9yZ0a'), `leak of 4aT7rE9cB1dF2gH3jK5mN6pQ8sX9yZ0a; got: ${out}`);
});
test('M77/MUST-1: lowercase api_key sk-key tail goes on the /i F9 form (case 5)', () => {
  const input = 'config api_key' + EQS + SK_TAIL + '.tail42';
  assert.ok(input.includes('tail42'), 'fixture self-check missing tail42');
  const out = redactErrorText(input);
  assert.ok(!out.includes('tail42'), `leak of tail42; got: ${out}`);
  assert.ok(!out.includes('Tr4il9F2aB7cD1eF3aB6c'), `leak of Tr4il9F2aB7cD1eF3aB6c; got: ${out}`);
});
test('M77/MUST-1: x-api-key header value tail goes too (case 6)', () => {
  const input = 'header x-api-key' + CLN + SP + SK_TAIL + '.tail55';
  assert.ok(input.includes('tail55'), 'fixture self-check missing tail55');
  const out = redactErrorText(input);
  assert.ok(!out.includes('tail55'), `leak of tail55; got: ${out}`);
  assert.ok(!out.includes('Tr4il9F2aB7cD1eF3aB6c'), `leak of Tr4il9F2aB7cD1eF3aB6c; got: ${out}`);
});

test('MUST-2: x-api-key rule fires on every casing (X-API-Key / X-Api-key / x-API-key)', () => {
  for (const name of ['X-API-Key', 'X-Api-key', 'x-API-key']) {
    const input = name + CLN + SP + ORDINARY;
    assert.ok(input.includes(ORDINARY), 'fixture self-check');
    const out = redactErrorText(input);
    assert.ok(!out.includes(ORDINARY), `${name} value leaked; got: ${out}`);
    assert.ok(out.toLowerCase().includes(name.toLowerCase() + CLN + SP + RED), `${name} name + placeholder expected; got: ${out}`);
  }
  const tailed = redactErrorText('X-API-Key' + CLN + SP + SK_TAIL + '.tail66');
  assert.ok(!tailed.includes('tail66') && !tailed.includes('Tr4il9F2aB7cD1eF3aB6c'), `casing+tail leak; got: ${tailed}`);
});

test('S3: uppercase internal host forms are redacted (LocalHost / HOST.DOCKER.INTERNAL / Metadata.Google.Internal / EC2.INTERNAL)', () => {
  const out = redactErrorText('dial LocalHost:3002; container->HOST.DOCKER.INTERNAL:8000; gcp Metadata.Google.Internal; aws db.EC2.INTERNAL timeout');
  assert.ok(!/localhost/i.test(out), `LocalHost leaked; got: ${out}`);
  assert.ok(!/host\.docker\.internal/i.test(out), `HOST.DOCKER.INTERNAL leaked; got: ${out}`);
  assert.ok(!/metadata\.google\.internal/i.test(out), `Metadata.Google.Internal leaked; got: ${out}`);
  assert.ok(!/ec2\.internal/i.test(out), `EC2.INTERNAL leaked; got: ${out}`);
});

test('S3: uppercase IPv6 ULA/link-local (FD12 and FE80 hextets) are redacted', () => {
  const out = redactErrorText('v6 route FD12:3456:789A::1 down; FE80::1%eth0 up');
  assert.ok(!out.toUpperCase().includes('FD12:'), `FD12 ULA leaked; got: ${out}`);
  assert.ok(!out.toUpperCase().includes('FE80'), `FE80 link-local leaked; got: ${out}`);
  const keep = redactErrorText('keep FE00::1 and FF02::2 multicast, and sha FE12AB34:5678');
  assert.ok(keep.includes('FE00::1') && keep.includes('FF02::2') && keep.includes('FE12AB34'), `out-of-range uppercase must survive; got: ${keep}`);
});

/* ─── TB-384 MUST-M2: the redaction shrink must not pull a window-edge secret in ───────
 * redactThenClamp hands the redactor `slice(0, cap + margin)`. When redactions inside
 * that window SHRINK it by more than the leftover, a secret cut at the window end (too
 * short for its rule, so never matched) slides back below the cap and survives the cut.
 * Fix: when the window cuts mid-token, drop the trailing non-whitespace run first.
 * Fixtures synthetic only (fake sk-test- key). Killer for the M2-revert mutant: reverting
 * the run-drop re-prints the 'sk-t' fragment at the end of the kept window.
 */
// 1101-char synthetic JWT: eyJ + 500 + '.' + 500 + '.' + 96 = 1101 (base64url charset).
const M2_JWT = `eyJ${'A'.repeat(500)}.${'B'.repeat(500)}.${'C'.repeat(96)}`;
const M2_KEY = 'sk-tes...mnop';

function m2NoFragment(out: string, secret: string, label: string) {
  for (let i = 0; i + 4 <= secret.length; i += 1) {
    const gram = secret.slice(i, i + 4);
    assert.equal(out.includes(gram), false, `${label}: 4-gram ${JSON.stringify(gram)} at ${i} survived; tail: ${out.slice(-48)}`);
  }
}

test('MUST-M2: redactThenClamp(300) — a JWT shrink must not pull the cap+margin-4 key fragment into the kept window', () => {
  // Gate repro shape: 1101-char JWT at 0, filler, key starting at cap+margin-4 = 1320.
  // Without the mid-token window drop the kept output ENDS with the 'sk-t' fragment
  // (the JWT redaction shrinks the window by 1091, sliding 1320 down to ~229 < 300).
  assert.equal(M2_JWT.length, 1101);
  const raw = M2_JWT + 'x'.repeat(218) + ' ' + M2_KEY;
  assert.equal(raw.indexOf(M2_KEY), 1320, 'key sits at cap+margin-4');
  const out = redactThenClamp(raw, 300);
  assert.ok(out.length <= 300, `clamped; got ${out.length}`);
  m2NoFragment(out, M2_KEY, 'straddling key@1320');
  assert.equal(out.includes(M2_JWT.slice(0, 12)), false, 'the JWT itself must be gone');
  assert.match(out, /\[redacted\]/);
});

test('MUST-M2: redactThenClamp(8000) — a >1024-char JWT shrink must not pull the cap+margin-4 key fragment below the cap', () => {
  // cap+margin = 9024: key at 9020 keeps only its first 4 chars in the window; the
  // 1101-char JWT (> margin) slides them from 9020 to ~7929 < 8000 without the fix.
  const raw = M2_JWT + 'x'.repeat(9020 - M2_JWT.length - 1) + ' ' + M2_KEY;
  assert.equal(raw.indexOf(M2_KEY), 9020, 'key sits at cap+margin-4');
  assert.ok(M2_JWT.length > 1024, 'the in-window JWT must be longer than the margin');
  const out = redactThenClamp(raw, 8000);
  assert.ok(out.length <= 8000, `clamped; got ${out.length}`);
  m2NoFragment(out, M2_KEY, 'straddling key@9020');
  assert.equal(out.includes(M2_JWT.slice(0, 12)), false, 'the JWT itself must be gone');
  assert.match(out, /\[redacted\]/);
});
