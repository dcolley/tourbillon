/**
 * PTTP-4: the done signal carries a short redacted result, and a runner done
 * is marked hasResult so the busy row is not keyed on the word "Result:".
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { CONCIERGE_CONTENTS_LIMIT, queueConciergeSignal, taskProgressSignalPayload } from './concierge-signal';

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
});
