/**
 * TB-386 (MUST-2/3/4/7): the heartbeat header poller, `HeartbeatRunStatusLive`.
 *
 * Driven with a fake setInterval/clearInterval clock (exact ms control — the 2000 ms
 * period is pinned to the millisecond so P01-style interval changes go red) and a
 * stubbed global fetch, mounted through the #373 linkedom DOM the other live-client
 * harness tests use (react-dom/client + act).
 *
 * Cells:
 *  - MUST-4: first tick waits exactly 2000 ms, ticks every 2000 ms while non-terminal
 *    (1999 ms fires nothing). Kills P01.
 *  - MUST-2: a CI-run cell per terminal state — succeeded, failed, cancelled,
 *    timed_out, coalesced, skipped — where no interval is ever created and fetch is
 *    never called. Kills P02-P07 (timed_out is the MUST-2 product gap closed in this
 *    PR: POLL_TERMINAL_EXTRA_STATUSES).
 *  - MUST-3: the interval is cleared on unmount, on a runId change, and on a
 *    transition into a terminal state; after terminal nothing resumes (S6). Kills T01.
 *  - MUST-7: a non-OK response and a thrown fetch keep the last status, never throw
 *    into the island, and the next tick still polls. Kills E01-E03.
 */
import { describe, it, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { act } from 'react';
import { bootLinkedom, type LinkedomBoot } from '../components/assistant/linkedom-test-dom';

type Island = typeof import('../app/(dashboard)/heartbeat/[runId]/heartbeat-run-status-live');

/** Exact-ms fake clock; replaces globalThis.setInterval/clearInterval while a test runs. */
class FakeClock {
  now = 0;
  created: number[] = [];
  cleared: number[] = [];
  private nextId = 1;
  private timers = new Map<number, { cb: () => unknown; every: number; next: number }>();

  setInterval = (cb: () => unknown, ms: number): number => {
    const id = this.nextId++;
    this.timers.set(id, { cb, every: ms, next: this.now + ms });
    this.created.push(id);
    return id;
  };

  clearInterval = (id: number): void => {
    this.timers.delete(id);
    this.cleared.push(id);
  };

  activeCount(): number {
    return this.timers.size;
  }

  /** Advance the fake clock by `ms` (1 ms steps); returns the callbacks' promises. */
  advance(ms: number): Promise<unknown>[] {
    const fired: Promise<unknown>[] = [];
    for (let elapsed = 0; elapsed < ms; elapsed += 1) {
      this.now += 1;
      for (const t of this.timers.values()) {
        if (t.next <= this.now) {
          t.next += t.every;
          fired.push(Promise.resolve(t.cb()));
        }
      }
    }
    return fired;
  }
}

type Reply =
  | { ok: true; json: unknown }
  | { ok: false; status: number }
  | { throw: true };

describe('HeartbeatRunStatusLive poller (TB-386 MUST-2/3/4/7)', () => {
  const RUN_URL = (runId: string) => `/api/jobs/heartbeat/${encodeURIComponent(runId)}/live`;

  let boot: LinkedomBoot;
  let HeartbeatRunStatusLive: Island['HeartbeatRunStatusLive'];
  let clock: FakeClock;
  let fetchCalls: string[] = [];
  let replies: Reply[] = [];
  let root: ReturnType<LinkedomBoot['createRoot']> | null = null;
  const previous = {
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    fetch: globalThis.fetch,
  };

  before(async () => {
    boot = await bootLinkedom();
    // Import the island AFTER the DOM exists (react-dom reads window at import).
    ({ HeartbeatRunStatusLive } = await import(
      '../app/(dashboard)/heartbeat/[runId]/heartbeat-run-status-live'
    ));
  });

  after(async () => {
    await boot.restore();
  });

  beforeEach(() => {
    clock = new FakeClock();
    fetchCalls = [];
    replies = [];
    globalThis.setInterval = clock.setInterval as unknown as typeof globalThis.setInterval;
    globalThis.clearInterval = clock.clearInterval as unknown as typeof globalThis.clearInterval;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      fetchCalls.push(url);
      const reply: Reply = replies.shift() ?? {
        ok: true,
        json: { state: 'active', logs: [], heartbeatRun: { status: 'running' } },
      };
      if ('throw' in reply) throw new Error('synthetic network failure');
      if (!reply.ok) return new Response('{"error":"boom"}', { status: reply.status });
      return new Response(JSON.stringify(reply.json), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;
  });

  afterEach(async () => {
    if (root) {
      const current = root;
      root = null;
      await act(async () => {
        current.unmount();
      });
    }
    globalThis.setInterval = previous.setInterval;
    globalThis.clearInterval = previous.clearInterval;
    globalThis.fetch = previous.fetch;
  });

  async function mount(runId: string, initialStatus: string): Promise<void> {
    if (root) throw new Error('mount called twice — unmount first');
    root = boot.createRoot(boot.host);
    await act(async () => {
      root!.render(React.createElement(HeartbeatRunStatusLive, { runId, initialStatus }));
    });
  }

  async function rerender(runId: string, initialStatus: string): Promise<void> {
    if (!root) throw new Error('rerender before mount');
    await act(async () => {
      root!.render(React.createElement(HeartbeatRunStatusLive, { runId, initialStatus }));
    });
  }

  async function tick(ms: number): Promise<void> {
    const fired = clock.advance(ms);
    await act(async () => {
      await Promise.allSettled(fired);
    });
  }

  function badge(): Element {
    const el = boot.host.querySelector('[data-testid="heartbeat-run-status-badge"]');
    assert.ok(el, 'badge must stay mounted through polls');
    return el;
  }

  const status = () => badge().getAttribute('data-status');

  // ---------------------------------------------------------------- MUST-4 (P01)
  it('polls every 2000 ms while non-terminal — first tick waits exactly 2s', async () => {
    await mount('run-a', 'running');
    assert.deepEqual(fetchCalls, [], 'no immediate fetch; the server render is the initial state (S5)');
    await tick(1999);
    assert.deepEqual(fetchCalls, [], 'nothing fires before 2000 ms');
    await tick(1);
    assert.deepEqual(fetchCalls, [RUN_URL('run-a')], 'first tick fires at exactly 2000 ms');
    await tick(1999);
    assert.equal(fetchCalls.length, 1, 'nothing fires between 2000 and 4000 ms');
    await tick(1);
    assert.equal(fetchCalls.length, 2, 'second tick fires at exactly 4000 ms');
    assert.equal(clock.activeCount(), 1, 'exactly one live interval');
  });

  it('queued also stays live (non-terminal vocabulary)', async () => {
    await mount('run-a', 'queued');
    await tick(6000);
    assert.equal(fetchCalls.length, 3, 'queued keeps polling every 2s');
  });

  // ---------------------------------------------------------------- MUST-2 (P02-P07)
  for (const terminal of ['succeeded', 'failed', 'cancelled', 'timed_out', 'coalesced', 'skipped']) {
    it(`stops polling on '${terminal}': no interval is ever created and fetch is never called`, async () => {
      await mount('run-a', terminal);
      await tick(10_000);
      assert.deepEqual(fetchCalls, [], `a ${terminal} run must never poll`);
      assert.equal(clock.created.length, 0, `no setInterval while ${terminal}`);
      assert.equal(clock.activeCount(), 0);
    });
  }

  // ---------------------------------------------------------------- MUST-3 (T01)
  it('clears the interval on unmount and stops fetching', async () => {
    await mount('run-a', 'running');
    await tick(2000);
    assert.equal(fetchCalls.length, 1);
    const live = clock.created[0];
    await act(async () => {
      root!.unmount();
      root = null;
    });
    assert.ok(clock.cleared.includes(live), 'cleanup must clearInterval the running interval');
    assert.equal(clock.activeCount(), 0, 'no timer survives unmount');
    await tick(6000);
    assert.equal(fetchCalls.length, 1, 'no fetch after unmount');
  });

  it('clears the old interval on a runId change and only polls the new run', async () => {
    await mount('run-a', 'running');
    await tick(2000);
    assert.deepEqual(fetchCalls, [RUN_URL('run-a')]);
    await rerender('run-b', 'running');
    assert.equal(clock.activeCount(), 1, 'runId change must leave exactly one live interval, not two');
    await tick(2000);
    assert.deepEqual(fetchCalls, [RUN_URL('run-a'), RUN_URL('run-b')]);
    await tick(2000);
    assert.deepEqual(
      fetchCalls,
      [RUN_URL('run-a'), RUN_URL('run-b'), RUN_URL('run-b')],
      'the stale run-a interval must not keep fetching in the background',
    );
  });

  it('clears the interval when a poll flips the status to terminal, and never resumes', async () => {
    replies.push({ ok: true, json: { state: 'completed', logs: [], heartbeatRun: { status: 'succeeded' } } });
    await mount('run-a', 'running');
    await tick(2000);
    assert.equal(status(), 'succeeded', 'badge adopts the terminal status');
    assert.equal(clock.activeCount(), 0, 'the transition to terminal must clear the interval');
    await tick(10_000);
    assert.equal(fetchCalls.length, 1, 'no poll resumes after a terminal status (S6)');
    assert.equal(status(), 'succeeded');
  });

  // ---------------------------------------------------------------- MUST-7 (E01-E03)
  it('a non-OK response keeps the last status, does not crash, and the next tick retries', async () => {
    replies.push(
      { ok: false, status: 500 },
      { ok: true, json: { state: 'completed', logs: [], heartbeatRun: { status: 'succeeded' } } },
    );
    await mount('run-a', 'running');
    await tick(2000);
    assert.equal(fetchCalls.length, 1);
    assert.equal(status(), 'running', 'a 5xx must not overwrite the last known status');
    assert.match(badge().textContent ?? '', /Running/);
    assert.equal(clock.activeCount(), 1, 'a 5xx must not stop the poll');
    await tick(2000);
    assert.equal(fetchCalls.length, 2, 'the next 2s tick still polls after a 5xx');
    assert.equal(status(), 'succeeded', 'recovery updates the badge');
  });

  it('a thrown fetch keeps the last status, does not crash, and the next tick retries', async () => {
    replies.push(
      { throw: true },
      { ok: true, json: { state: 'active', logs: [], heartbeatRun: { status: 'running' } } },
    );
    await mount('run-a', 'running');
    await tick(2000);
    assert.equal(fetchCalls.length, 1);
    assert.equal(status(), 'running', 'a network failure must not overwrite the last known status');
    assert.match(badge().textContent ?? '', /Running/);
    assert.equal(clock.activeCount(), 1, 'a thrown fetch must not stop the poll');
    await tick(2000);
    assert.equal(fetchCalls.length, 2, 'the next 2s tick still polls after a network failure');
  });
});
