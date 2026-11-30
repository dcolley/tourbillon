/**
 * PTTP-4: the done signal carries a short redacted result, and a runner done
 * is marked hasResult so the busy row is not keyed on the word "Result:".
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CONCIERGE_CONTENTS_LIMIT, queueConciergeSignal, taskProgressSignalPayload } from './concierge-signal';
import { clearKnownSecrets, registerKnownSecrets } from '@tourbillon/shared/redact-error';

const SECRET = 'sk-test-abcdefghij';

function done(over: Record<string, unknown> = {}) {
  return {
    companyId: 'c',
    agentId: 'a',
    chatTaskId: 't',
    runId: 'r',
    title: 'Ship the runbook',
    stage: 'done' as const,
    status: 'succeeded' as const,
    ...over,
  };
}

describe('concierge-signal-tb369', () => {
  it('AC3: a done detail is in the notice and a secret is redacted', () => {
    const payload = taskProgressSignalPayload(done({ detail: `shipped with ${SECRET}` }));
    assert.match(payload.contents, /Result:/);
    assert.match(payload.contents, /\[redacted\]/);
    assert.equal(payload.contents.includes(SECRET), false);
    assert.equal(payload.attributes.hasResult, '1');
  });

  it('M2: a long detail is sliced before it is redacted and the notice stays within the contents cap', () => {
    const tail = 'sk-test-tailsecret';
    const detail = `head ${SECRET} ` + 'y'.repeat(4000) + tail;
    const payload = taskProgressSignalPayload(done({ detail }));
    assert.ok(payload.contents.length <= CONCIERGE_CONTENTS_LIMIT);
    assert.equal(payload.contents.includes(tail), false);
    assert.equal(payload.contents.includes(SECRET), false);
  });

  it('a tool-sourced done does not set hasResult', () => {
    const payload = taskProgressSignalPayload(done({ detail: 'the summary', source: 'tool' }));
    assert.equal(payload.attributes.hasResult, undefined);
    assert.match(payload.contents, /Result: the summary/);
  });

  it('title-only done has no Result line and no hasResult', () => {
    const payload = taskProgressSignalPayload(done());
    assert.equal(payload.contents.includes('Result:'), false);
    assert.equal(payload.attributes.hasResult, undefined);
  });

  it('AC5: queueConciergeSignal forwards requestContext', async () => {
    const seen: unknown[] = [];
    const session = {
      queueSignal: async (_signal: unknown, opts?: { requestContext?: unknown }) => {
        seen.push(opts?.requestContext);
      },
    };
    const ctx = { marker: 'origin-ctx' };
    await queueConciergeSignal(session, { contents: 'hello' }, { requestContext: ctx });
    assert.equal(seen[0], ctx);
  });

  // ─── MUST-M / RB-4 (rev3): redact THEN cut ────────────────────────────────────────────
  // A secret straddling the 300-char event cap must be replaced BEFORE the cut. The old
  // slice-before-redact order left the straddling prefix (>= 4 chars) in `contents`.
  // The straddle cells below ARE the mutant-proofing for "slice moves back before the
  // redact": reverting the order at the site re-leaks the 4-gram at the cut.
  const KEY = ['sk', 'test', 'abcdefghij'].join('-'); // 18 chars
  const KNOWN = 'zzkn0wnv4lue9';
  const FILL = 'o'; // absent from both fixtures — filler 4-grams can't false-positive

  function assertNoFragment(out: string, secret: string, label: string) {
    for (let i = 0; i + 4 <= secret.length; i += 1) {
      const gram = secret.slice(i, i + 4);
      assert.equal(out.includes(gram), false, `${label}: 4-gram ${JSON.stringify(gram)} at ${i} survived`);
    }
  }

  it('RB-4 rev3: a key straddling the 300 cut leaves no 4-char fragment in the payload', () => {
    const detail = FILL.repeat(295) + '!' + KEY + ' ok done.'; // key starts at index 296
    const payload = taskProgressSignalPayload(done({ detail }));
    const out = JSON.stringify(payload);
    assertNoFragment(out, KEY, 'straddling key');
    // The placeholder straddles the 300 cut at offset 296 — only its harmless prefix
    // is visible; the security property is assertNoFragment.
    assert.match(payload.contents, /\[red/);
    assert.ok(payload.contents.length <= CONCIERGE_CONTENTS_LIMIT);
  });

  it('RB-4 rev3: a registered known secret straddling the cut is scrubbed on the margined window', () => {
    registerKnownSecrets([KNOWN]);
    try {
      const detail = FILL.repeat(295) + '!' + KNOWN + ' ok done.';
      const payload = taskProgressSignalPayload(done({ detail }));
      const out = JSON.stringify(payload);
      assertNoFragment(out, KNOWN, 'straddling known secret');
      assert.match(payload.contents, /\[red/);
    } finally {
      clearKnownSecrets();
    }
  });

  it('RB-4 rev3 mutant-proof: an in-cap fixture key is masked (fails if the redact step is dropped)', () => {
    const detail = `head ok ` + FILL.repeat(20) + '!' + KEY + ' ok done.'; // '!' satisfies the lookbehind
    const payload = taskProgressSignalPayload(done({ detail }));
    assertNoFragment(JSON.stringify(payload), KEY, 'in-cap key');
    assert.match(payload.contents, /\[redacted\]/);
  });

  it('RB-4 rev3: a key at 7996 of a long detail never reaches the payload', () => {
    registerKnownSecrets([KNOWN]);
    try {
      const keyDetail = FILL.repeat(7995) + '!' + KEY + ' ok done.';
      const knownDetail = FILL.repeat(7995) + '!' + KNOWN + ' ok done.';
      for (const [detail, secret, label] of [
        [keyDetail, KEY, 'key@7996'],
        [knownDetail, KNOWN, 'known@7996'],
      ] as const) {
        const payload = taskProgressSignalPayload(done({ detail }));
        const out = JSON.stringify(payload);
        assertNoFragment(out, secret, label);
      }
    } finally {
      clearKnownSecrets();
    }
  });
});
