import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  EXTERNAL_HARNESS_KINDS,
  externalHarnessKindFromAgentFields,
  externalHarnessLabel,
  isExternalHarnessAgent,
} from './harness-agent';

const HERMES_LOCAL = { harness: 'hermes', mode: 'local', command: 'hermes run --in -' } as const;
const OPENCODE_REMOTE = {
  harness: 'opencode',
  mode: 'remote',
  harnessBaseUrl: 'https://opencode.example.ts.net',
  apiToken: 'x'.repeat(16),
} as const;

test('external kind: hermes bind', () => {
  assert.equal(externalHarnessKindFromAgentFields('harness_local', HERMES_LOCAL), 'hermes');
  assert.equal(isExternalHarnessAgent('harness_local', HERMES_LOCAL), true);
});

test('external kind: opencode bind', () => {
  assert.equal(externalHarnessKindFromAgentFields('harness_local', OPENCODE_REMOTE), 'opencode');
  assert.equal(isExternalHarnessAgent('harness_local', OPENCODE_REMOTE), true);
});

test('in-product harness_local is not external', () => {
  assert.equal(externalHarnessKindFromAgentFields('harness_local', { provider: 'lmstudio' }), null);
  assert.equal(externalHarnessKindFromAgentFields('harness_local', {}), null);
  assert.equal(isExternalHarnessAgent('harness_local', { provider: 'ollama' }), false);
});

test('native agent types are never external', () => {
  for (const adapter of ['lmstudio', 'ollama', 'http', 'process']) {
    assert.equal(externalHarnessKindFromAgentFields(adapter, HERMES_LOCAL), null);
  }
});

test('malformed binds are not external (wake path fails closed separately)', () => {
  // harness key present but fails schema (remote without token / local without transport)
  assert.equal(
    externalHarnessKindFromAgentFields('harness_local', { harness: 'hermes', mode: 'remote' }),
    null,
  );
  assert.equal(externalHarnessKindFromAgentFields('harness_local', { harness: 'hermes', mode: 'local' }), null);
  assert.equal(
    externalHarnessKindFromAgentFields('harness_local', { harness: 'opencode', mode: 'remote', harnessBaseUrl: 'https://x.example' }),
    null,
  );
  // unknown harness family / junk shapes
  assert.equal(externalHarnessKindFromAgentFields('harness_local', { harness: 'zephyr', mode: 'local', command: 'x' }), null);
  assert.equal(externalHarnessKindFromAgentFields('harness_local', null), null);
  assert.equal(externalHarnessKindFromAgentFields('harness_local', undefined), null);
  assert.equal(externalHarnessKindFromAgentFields('harness_local', ['harness']), null);
});

test('labels and kinds', () => {
  assert.deepEqual([...EXTERNAL_HARNESS_KINDS], ['hermes', 'opencode']);
  assert.equal(externalHarnessLabel('hermes'), 'External harness — Hermes');
  assert.equal(externalHarnessLabel('opencode'), 'External harness — OpenCode');
});
