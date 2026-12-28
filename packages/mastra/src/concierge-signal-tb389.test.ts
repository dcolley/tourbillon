/**
 * #389 AC1/AC2 signal payloads:
 * - the new `retrying` stage gets its own copy and is never worded as "started";
 * - the `needs_review` notice states the (redacted, clamped) reason instead of
 *   only "did not finish and needs another look";
 * - the `started` copy and the skipped/decision line are unchanged.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { taskProgressSignalPayload, type TaskProgressEventShape } from './concierge-signal';

const SECRET = 'sk-test-abcdefghij';

function ev(over: Partial<TaskProgressEventShape> = {}): TaskProgressEventShape {
  return {
    companyId: 'c',
    agentId: 'a',
    chatTaskId: 't',
    runId: 'r',
    title: 'Ship the runbook',
    stage: 'retrying',
    status: 'running',
    ...over,
  };
}

describe('concierge-signal-tb389', () => {
  it('AC1: the retrying copy is not a started notice', () => {
    const payload = taskProgressSignalPayload(ev());
    assert.match(payload.contents, /retrying/i);
    assert.equal(
      payload.contents.includes('Background task started'),
      false,
      'a retry must not be worded as a start (#389 AC1)',
    );
    assert.equal(payload.attributes.stage, 'retrying');
  });

  it('AC1: the started copy is unchanged (first claim only)', () => {
    const payload = taskProgressSignalPayload(
      ev({ stage: 'started', status: 'running' }),
    );
    assert.match(payload.contents, /^Background task started: "Ship the runbook"\./);
  });

  it('AC2: needs_review states the reason when the runner carried one', () => {
    const payload = taskProgressSignalPayload(
      ev({ stage: 'needs_review', status: 'failed', detail: 'model 500 upstream' }),
    );
    assert.match(payload.contents, /did not finish/);
    assert.match(payload.contents, /model 500 upstream/);
  });

  it('AC2: needs_review without a reason keeps the short line', () => {
    const payload = taskProgressSignalPayload(
      ev({ stage: 'needs_review', status: 'failed' }),
    );
    assert.match(payload.contents, /did not finish and needs another look\./);
  });

  it('AC2: the needs_review reason is redacted before it reaches the notice', () => {
    const payload = taskProgressSignalPayload(
      ev({ stage: 'needs_review', status: 'failed', detail: `boom ${SECRET}` }),
    );
    assert.equal(payload.contents.includes(SECRET), false, 'the secret must not ride the reason');
    assert.match(payload.contents, /\[redacted\]/);
  });

  it('needs_review skipped stays the blocked-decision line', () => {
    const payload = taskProgressSignalPayload(
      ev({ stage: 'needs_review', status: 'skipped' }),
    );
    assert.match(payload.contents, /blocked and needs a decision/);
    assert.equal(payload.contents.includes('retrying'), false);
  });
});
