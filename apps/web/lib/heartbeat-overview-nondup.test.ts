/**
 * TB-386 (soft S1): the Overview "Heartbeat run" card must stay free of a duplicated
 * run status. The single source of the run status is the page-header
 * HeartbeatRunStatusLive (pinned structurally in lib/heartbeat-run-page-header.test.ts);
 * re-adding the card-header StatusBadge (J01) or the "Run status" RunField cell (J02)
 * puts two run-status widgets back on Overview.
 *
 * House style for placement non-regressions is a source-region pin (same technique as
 * packages/scheduler/src/ci-coverage-s316-s4-s328-s4.test.ts): JobDetailLive is a
 * client component behind interactive Tabs, so a markup render here would couple this
 * file to the tab machinery; the pin instead reads the file and asserts the
 * HeartbeatRunSection region stays status-free — while pinning the region anchors so
 * the assertion cannot go vacuous.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const webRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = readFileSync(
  join(webRoot, 'app/(dashboard)/jobs/[queue]/[jobId]/job-detail-live.tsx'),
  'utf8',
);

function region(startNeedle: string, endNeedle: string): string {
  const start = src.indexOf(startNeedle);
  assert.ok(start >= 0, `anchor lost: ${startNeedle} — update this pin`);
  const end = src.indexOf(endNeedle, start + startNeedle.length);
  assert.ok(end > start, `region end lost: ${endNeedle} — update this pin`);
  return src.slice(start, end);
}

describe('#385 Overview no longer duplicates the heartbeat run status (S1)', () => {
  const runSection = region('function HeartbeatRunSection', 'function DetailField');

  it('the pinned region really is the Heartbeat run card (not vacuous)', () => {
    assert.match(runSection, /<h2 className="text-sm font-semibold">Heartbeat run<\/h2>/);
    assert.match(runSection, /<RunField label="Wake source"/);
    assert.match(runSection, /label="Started"/);
    assert.match(runSection, /label="Last seen"/);
    assert.match(runSection, /label="Finished"/);
  });

  it('no StatusBadge inside the Heartbeat run card (J01 killer)', () => {
    assert.doesNotMatch(
      runSection,
      /<StatusBadge/,
      'the run status lives in the page header (HeartbeatRunStatusLive); do not re-add a card-header StatusBadge',
    );
  });

  it('no "Run status" cell inside the Heartbeat run card (J02 killer)', () => {
    assert.doesNotMatch(
      runSection,
      /label="Run status"/,
      'the run status lives in the page header (HeartbeatRunStatusLive); do not re-add a Run status RunField',
    );
  });

  it('the BullMQ State badge (different vocabulary) is still allowed outside the card', () => {
    // Sanity: this file is not pinned to zero StatusBadges — DetailField's State badge
    // is pre-existing and Overview-only by design (contract C10).
    assert.match(src, /<StatusBadge status=\{value\} \/>/);
  });
});
