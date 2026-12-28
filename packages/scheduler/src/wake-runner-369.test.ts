/**
 * PTTP-4 M10: each Run Task branch that can produce assistant text puts it on WakeResult.
 * P22–P25 apply against these lines; this file is auto-run by scheduler test:unit.
 */
import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';
import { TripwireDetector } from '@tourbillon/mastra';
import { rememberHarnessAssistantText } from './adapters/harness-adapter';
import { connection } from './redis';
import { redisPub } from './redis-pub';
import { durableWakeSuccess, harnessWakeSuccess, raceStreamWithAbort } from './wake-runner';

after(() => {
  redisPub.disconnect();
  connection.disconnect();
});

describe('wake-runner-369', () => {
  it('P22: raceStreamWithAbort keeps the final assistant text', async () => {
    const ac = new AbortController();
    const raced = await raceStreamWithAbort({
      streamFn: async () => ({
        runId: 'run-22',
        output: { text: Promise.resolve('  the final text  ') },
        cleanup: () => undefined,
      }),
      abortSignal: ac.signal,
      tripwireDetector: new TripwireDetector('run-22'),
    });
    assert.equal(raced.outputText, '  the final text  ');
  });

  it('P23: the harness branch returns outputText', () => {
    const wake = harnessWakeSuccess('run-23', { outputText: 'harness said this' });
    assert.equal(wake.status, 'succeeded');
    assert.equal(wake.outputText, 'harness said this');
    assert.equal(harnessWakeSuccess('run-23b', {}).outputText, undefined);
  });

  it('P24: the durable branch returns outputText', () => {
    const wake = durableWakeSuccess('run-24', { outputText: 'durable said this' });
    assert.equal(wake.status, 'succeeded');
    assert.equal(wake.outputText, 'durable said this');
    assert.equal(durableWakeSuccess('run-24b', {}).outputText, undefined);
  });

  it('P25: runWithHarness records assistant text from controller events', () => {
    const first = rememberHarnessAssistantText('Started the export.', undefined);
    assert.equal(first, 'Started the export.');
    const next = rememberHarnessAssistantText(undefined, first);
    assert.equal(next, 'Started the export.');
    assert.equal(rememberHarnessAssistantText('Final report.', first), 'Final report.');
  });
});
