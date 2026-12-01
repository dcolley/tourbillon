/**
 * #385: the heartbeat detail page header must render a colour-coded run-status
 * badge for every real `heartbeat_runs.status` value.
 *
 * Repo test convention: no DOM test library — render the pure presentational
 * badge via react-dom/server and assert on the markup (like agent-active-chip.test.ts).
 *
 * Colour contract (Derek's brief):
 *   running   blue + subtle pulse
 *   succeeded green
 *   failed    red
 *   cancelled / timed_out  amber
 *   queued / coalesced / skipped / unknown  muted grey (never destructive)
 *
 * Mutant control: drop `animate-pulse` (or swap succeeded→red) and the matching
 * assertion goes RED while the untouched siblings stay GREEN.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { HEARTBEAT_STATUSES } from '@tourbillon/shared/heartbeat-status';
import {
  HeartbeatRunStatusBadge,
  heartbeatStatusClasses,
  heartbeatStatusLabel,
} from './heartbeat-status-badge';

const render = (status: string) =>
  renderToStaticMarkup(React.createElement(HeartbeatRunStatusBadge, { status }));

describe('HeartbeatRunStatusBadge (#385): one render per real status', () => {
  for (const status of HEARTBEAT_STATUSES) {
    it(`renders a badge for '${status}' with its status text`, () => {
      const html = render(status);
      assert.match(html, /data-testid="heartbeat-run-status-badge"/);
      assert.match(html, new RegExp(`data-status="${status}"`));
      assert.match(html, new RegExp(`>${heartbeatStatusLabel(status)}</`));
    });
  }

  it('running: blue with a subtle pulse', () => {
    const html = render('running');
    assert.match(html, /bg-blue-100/);
    assert.match(html, /text-blue-700/);
    assert.match(html, /animate-pulse/);
    assert.doesNotMatch(html, /bg-red-|text-red-/);
  });

  it('succeeded: green, never red', () => {
    const html = render('succeeded');
    assert.match(html, /bg-green-100/);
    assert.doesNotMatch(html, /bg-red-|text-red-/);
  });

  it('failed: red', () => {
    const html = render('failed');
    assert.match(html, /bg-red-100/);
    assert.match(html, /text-red-700/);
  });

  it('cancelled and timed_out: amber', () => {
    for (const status of ['cancelled', 'timed_out']) {
      const html = render(status);
      assert.match(html, /bg-amber-100/, `${status} is amber`);
      assert.doesNotMatch(html, /bg-red-/, `${status} is not error-red`);
    }
  });

  it('queued, coalesced and skipped: muted grey, never error-red', () => {
    for (const status of ['queued', 'coalesced', 'skipped']) {
      const html = render(status);
      assert.match(html, /bg-muted/, `${status} is muted`);
      assert.match(html, /text-muted-foreground/, `${status} uses muted text`);
      assert.doesNotMatch(html, /bg-red-|bg-destructive/, `${status} is not destructive`);
    }
  });

  it('unknown statuses fall back to the muted treatment (schema never writes them red)', () => {
    const html = render('brand_new_status');
    assert.match(html, /bg-muted/);
    assert.doesNotMatch(html, /bg-red-|bg-destructive/);
    assert.match(html, />Brand new status</, 'underscores are spaced and it is capitalised');
  });
});

describe('heartbeatStatusClasses (#385): table is testable without React', () => {
  it('is case/whitespace tolerant like statusBadgeVariant', () => {
    assert.equal(heartbeatStatusClasses('Running'), heartbeatStatusClasses('running'));
    assert.equal(heartbeatStatusClasses(' TIMED_OUT '), heartbeatStatusClasses('timed_out'));
  });

  it('every real status has an explicit non-empty class string', () => {
    for (const status of HEARTBEAT_STATUSES) {
      assert.ok(heartbeatStatusClasses(status).length > 0, status);
    }
  });

  it('only running pulses', () => {
    for (const status of [...HEARTBEAT_STATUSES, 'timed_out', 'unknown']) {
      if (status === 'running') {
        assert.match(heartbeatStatusClasses(status), /animate-pulse/);
      } else {
        assert.doesNotMatch(heartbeatStatusClasses(status), /animate-pulse/, status);
      }
    }
  });

  it('only running pulses in the RENDERED badge too (catches animate-pulse on the badge class list)', () => {
    // The classes table alone misses a mutation that adds animate-pulse to the
    // Badge className in HeartbeatRunStatusBadge — assert the markup as well.
    for (const status of [...HEARTBEAT_STATUSES, 'timed_out', 'brand_new_status']) {
      if (status === 'running') continue;
      assert.doesNotMatch(render(status), /animate-pulse/, status);
    }
  });
});
