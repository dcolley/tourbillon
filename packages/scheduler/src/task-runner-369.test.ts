/**
 * PTTP-4: stored result wins, the event detail is sliced before redaction,
 * and a cleared result is not announced again.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { chatTaskFinishUpdate, type RunnableChatTaskRow } from '@tourbillon/db';
import { clearKnownSecrets, registerKnownSecrets } from '@tourbillon/shared/redact-error';
import {
  pollTaskRunner,
  taskRunSettleProgressEvent,
  type TaskRunnerDeps,
} from './task-runner';
import type { HeartbeatJobData } from '@tourbillon/shared';
import type { WakeResult } from './wake-runner';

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

  // ─── MUST-M / RB-4 (rev3): redact THEN cut (both done branches) ───────────────────────
  // These straddle cells die if the site's `slice` moves back before the `redact`
  // (that is the mutant-proofing for that revert): the 4-gram at the cut reappears in
  // event.detail. KNOWN rides the margined window via registerKnownSecrets.
  const KEY = ['sk', 'test', 'abcdefghij'].join('-'); // 18 chars
  const KNOWN = 'zzkn0wnv4lue9';
  const FILL = 'o'; // absent from both fixtures

  function assertNoFragment(out: string, secret: string, label: string) {
    for (let i = 0; i + 4 <= secret.length; i += 1) {
      const gram = secret.slice(i, i + 4);
      assert.equal(out.includes(gram), false, `${label}: 4-gram ${JSON.stringify(gram)} at ${i} survived`);
    }
  }


  it('A/340: a failed terminal park never reports a result (stored result and output stay unannounced)', async () => {
    const event = await taskRunSettleProgressEvent({
      ...base,
      settle: 'waiting_on_user',
      wakeStatus: 'failed' as never,
      errorText: 'worker died',
      resultText: 'OUTPUT-B-from-the-crashing-run',
      readTaskState: async () => ({
        status: 'waiting_on_user',
        notes: 'failure: [runner] parked terminal, lost',
        result: 'STORED-RESULT-LEAK',
      }),
    });
    assert.equal(event.stage, 'failed');
    assert.match(event.detail!, /parked terminal/, 'the failure reason rides, not a result');
    assert.equal(event.detail?.includes('STORED-RESULT-LEAK'), false, 'a failed park never announces the stored result');
    assert.equal(event.detail?.includes('OUTPUT-B'), false, 'a failed park never announces run output');
  });

  it('N04 (task-runner.ts:234): stored result null falls through to resultText, redacted not leaked', async () => {
    const event = await taskRunSettleProgressEvent({
      ...base,
      settle: 'done',
      resultText: 'done: token sk-tes-mnop and tail',
      readTaskState: async () => ({ status: 'done', notes: null, result: null }),
    });
    assert.equal(event.stage, 'done');
    assert.ok(event.detail, 'resultText must be announced when the stored result is null');
    assert.ok(event.detail.includes('[redacted]'), `expected redaction marker in ${JSON.stringify(event.detail)}`);
    assert.equal(event.detail.includes('sk-tes-mnop'), false, 'secret must not reach event.detail');
    assertNoFragment(event.detail, 'sk-tes-mnop', 'N04 resultText secret');
  });

  it('RB-4 rev3 (stored-done branch): key straddling the 300 cut leaves no fragment in detail', async () => {
    const event = await taskRunSettleProgressEvent({
      ...base,
      settle: 'done',
      readTaskState: async () => ({ status: 'done', notes: null, result: FILL.repeat(295) + '!' + KEY + ' ok done.' }),
    });
    assert.equal(event.stage, 'done');
    assert.ok(event.detail);
    assert.ok(event.detail.length <= 300);
    assertNoFragment(event.detail, KEY, 'stored-done straddling key');
    // The placeholder itself straddles the 300 cut at offset 296 — its prefix is
    // visible, which is harmless; the security property is assertNoFragment.
    assert.match(event.detail, /\[red/);
  });

  it('RB-4 rev3 (stored-done branch): registered known secret straddling the cut is scrubbed', async () => {
    registerKnownSecrets([KNOWN]);
    try {
      const event = await taskRunSettleProgressEvent({
        ...base,
        settle: 'done',
        readTaskState: async () => ({ status: 'done', notes: null, result: FILL.repeat(295) + '!' + KNOWN + ' ok done.' }),
      });
      assert.ok(event.detail);
      assertNoFragment(event.detail, KNOWN, 'stored-done straddling known secret');
      assert.match(event.detail, /\[red/);
    } finally {
      clearKnownSecrets();
    }
  });

  it('RB-4 rev3 (settle branch): key straddling the 300 cut leaves no fragment in detail', async () => {
    const event = await taskRunSettleProgressEvent({
      ...base,
      settle: 'done',
      resultText: FILL.repeat(295) + '!' + KEY + ' ok done.',
      readTaskState: async () => null,
    });
    assert.equal(event.stage, 'done');
    assert.ok(event.detail);
    assert.ok(event.detail.length <= 300);
    assertNoFragment(event.detail, KEY, 'settle straddling key');
    assert.match(event.detail, /\[red/);
  });

  it('RB-4 rev3 (settle branch): key at 7996 never reaches a 300-char detail', async () => {
    registerKnownSecrets([KNOWN]);
    try {
      for (const [secret, label] of [[KEY, 'key@7996'], [KNOWN, 'known@7996']] as const) {
        const event = await taskRunSettleProgressEvent({
          ...base,
          settle: 'done',
          // Spaced fill (length-preserving): a whitespace-free 7995-char run would be
          // one giant trailing word, which the MUST-M2 window guard legitimately drops
          // entirely. The cell's real subject — the key straddling the 8000 cut — is
          // untouched: secret still starts at index 7996.
          resultText: ('o '.repeat(3997) + 'o') + '!' + secret + ' ok done.',
          readTaskState: async () => null,
        });
        assert.ok(event.detail);
        assertNoFragment(event.detail, secret, label);
      }
    } finally {
      clearKnownSecrets();
    }
  });

  // ─── AC3 guard (TB-384 Partial A port, Test seed #340) ──────────────────────────────
  // Seeded fakes/drain adapted to the head's fixture names (settles[] objects, progress
  // strings 'stage:status'); title and assertions preserved verbatim in spirit:
  // attempt 2 of 2 parks, and the fan-out NEVER announces a failed wake as done.
  function row(over: Partial<RunnableChatTaskRow> = {}): RunnableChatTaskRow {
    return {
      companyId: 'c',
      agentId: 'a',
      title: 'Ship the runbook',
      notes: null,
      position: 0,
      attempts: 0,
      paused: false,
      sourceThreadId: null,
      agentName: 'Ada',
      agentUrlKey: 'ada',
      agentStatus: 'active',
      companyStatus: 'active',
      ...over,
    } as unknown as RunnableChatTaskRow;
  }

  function fakes(opts: {
    rows: RunnableChatTaskRow[];
    wake?: (job: HeartbeatJobData) => Promise<WakeResult>;
  }) {
    const f = { deps: null as unknown as TaskRunnerDeps, settles: [] as Array<{ taskId: string; status: string }>, events: [] as Array<{ stage: string; status: string }> };
    f.deps = {
      db: null as unknown as TaskRunnerDeps['db'],
      listRunnable: async () => opts.rows,
      countActiveRuns: async () => ({ total: 0, task: 0 }),
      claim: async () => true,
      startWake: async (job) => (opts.wake ? opts.wake(job) : { runId: job.runId ?? '', status: 'succeeded' }),
      settle: async (taskId, status) => {
        f.settles.push({ taskId, status });
      },
      emitProgress: (event) => {
        f.events.push({ stage: event.stage, status: event.status });
      },
    };
    return f;
  }

  const drain = (s: Awaited<ReturnType<typeof pollTaskRunner>>) => Promise.all(s.started.map((x) => x.done));

  it('AC3 guard (#340): a failed terminal park still reports failure, never a result', async () => {
    const f = fakes({
      rows: [row({ taskId: 't-fail', attempts: 1 } as never)],
      wake: async (job) => ({ runId: job.runId ?? '', status: 'failed', errorText: 'model 500' }),
    });
    await drain(await pollTaskRunner(f.deps, { maxConcurrentRuns: 2 }));
    assert.equal(f.settles[0]!.status, 'waiting_on_user', 'attempt 2 of 2 parks (#340)');
    const ev = f.events.at(-1)!;
    assert.notEqual(ev.stage, 'done', 'a failed wake is never announced as done');
  });
});
