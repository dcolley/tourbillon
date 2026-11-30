/**
 * PTTP-4: stored result wins, the event detail is sliced before redaction,
 * and a cleared result is not announced again.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { chatTaskFinishUpdate } from '@tourbillon/db';
import { taskRunSettleProgressEvent } from './task-runner';

const base = {
  companyId: 'c',
  agentId: 'a',
  chatTaskId: 't',
  runId: 'r',
  title: 'Ship',
  wakeStatus: 'succeeded' as const,
};

describe('task-runner-369', () => {
  it('RB-6: the stored result wins over this run output (different strings)', async () => {
    const event = await taskRunSettleProgressEvent({
      ...base,
      settle: 'done',
      resultText: 'OUTPUT-B-from-the-runner',
      readTaskState: async () => ({ status: 'done', notes: null, result: 'STORED-A-from-completeMyTask' }),
    });
    assert.equal(event.stage, 'done');
    assert.equal(event.detail, 'STORED-A-from-completeMyTask');
    assert.equal(event.detail?.includes('OUTPUT-B'), false);
  });

  it('RB-4: event detail is at most 300 chars and a secret past the cut is absent', async () => {
    const secret = 'sk-test-abcdefghij';
    const head = `prefix ${secret} `;
    const raw = head + 'x'.repeat(5000) + ' sk-test-tailsecret';
    const event = await taskRunSettleProgressEvent({
      ...base,
      settle: 'done',
      resultText: raw,
      readTaskState: async () => null,
    });
    assert.ok(event.detail);
    assert.ok(event.detail.length <= 300);
    assert.equal(event.detail.includes(secret), false);
    assert.equal(event.detail.includes('sk-test-tailsecret'), false);
    assert.match(event.detail, /\[redacted\]/);
  });

  it('RB-5: a result cleared on reopen is not announced', async () => {
    const reopened = chatTaskFinishUpdate({
      existingNotes: 'note',
      status: 'pending',
      result: 'OLD-RESULT-R1',
    });
    assert.equal(reopened.result, null);
    const event = await taskRunSettleProgressEvent({
      ...base,
      settle: 'done',
      readTaskState: async () => ({ status: 'done', notes: 'note', result: null }),
    });
    assert.equal(event.detail, undefined);
    assert.equal(JSON.stringify(event).includes('OLD-RESULT-R1'), false);
  });

  it('a wake with no output invents nothing', async () => {
    const event = await taskRunSettleProgressEvent({
      ...base,
      settle: 'done',
      readTaskState: async () => ({ status: 'done', notes: null, result: null }),
    });
    assert.equal(event.detail, undefined);
  });
});
