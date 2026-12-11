/**
 * #281 call-site pin for the external-harness hire path.
 *
 * agents-harness-create.test.ts drives createAgent({harness}) directly, so nothing pinned
 * that hireAgent in app/(dashboard)/agent/new/page.tsx actually parses the harness form
 * fields and passes them through — reverting the action to the old no-harness shape would
 * keep the unit suite and tsc green while the UI silently stopped ever creating external
 * agents. Same class as the save-concierge-model wiring pin: assert on the real call site.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const PAGE = readFileSync(join(__dirname, 'page.tsx'), 'utf8');
const FIELDS = readFileSync(join(__dirname, '../harness-connection-fields.tsx'), 'utf8');
const INSTRUCTIONS = readFileSync(join(__dirname, 'agent-instruction-fields.tsx'), 'utf8');

function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
}

function hireAgentBody(): string {
  const start = PAGE.indexOf('async function hireAgent(');
  assert.ok(start > 0, 'hireAgent server action found in new/page.tsx');
  const next = PAGE.indexOf('\nasync function ', start + 1);
  const after = PAGE.indexOf('\nexport ', start + 1);
  const ends = [next, after].filter((n) => n > start);
  const body = PAGE.slice(start, ends.length > 0 ? Math.min(...ends) : undefined);
  assert.ok(body.includes('createAgent('), 'slice covers the real hire action');
  return stripComments(body);
}

function callArguments(code: string, callOpen: string): string {
  const openAt = code.indexOf(callOpen);
  assert.ok(openAt >= 0, `${callOpen} found in the body slice`);
  let depth = 1;
  for (let i = openAt + callOpen.length; i < code.length; i += 1) {
    if (code[i] === '(') depth += 1;
    else if (code[i] === ')') {
      depth -= 1;
      if (depth === 0) return code.slice(openAt + callOpen.length, i);
    }
  }
  assert.fail(`${callOpen} has no matching close paren in the body slice`);
}

describe('hireAgent → createAgent harness wiring (#281)', () => {
  const body = hireAgentBody();

  it('reads harnessKind and the bind fields from the form', () => {
    assert.match(body, /formData\.get\(['"]harnessKind['"]\)/);
    for (const field of [
      'harnessMode',
      'harnessCommand',
      'harnessLocalBaseUrl',
      'harnessBaseUrl',
      'harnessApiToken',
      'harnessCallbackBaseUrl',
    ]) {
      assert.ok(body.includes(field), `hireAgent reads ${field} from the form`);
    }
  });

  it('passes harness through to createAgent as code, not prose', () => {
    const args = callArguments(body, 'createAgent(');
    assert.match(args, /\bharness\b/, 'createAgent receives the harness input');
  });

  it('maps the external radio without turning it into an in-product harness', () => {
    assert.match(
      body,
      /runtimeRaw\s*===\s*'harness'\s*\?\s*'harness'\s*:\s*'agent'/,
      "runtimeType maps 'harness' only to 'harness'; 'external' falls to 'agent' + harness bind",
    );
  });

  it('rejects an external selection with no valid harness kind instead of hiring native (#281 review)', () => {
    // The bind is built only under the external radio, and only after the kind is
    // validated — blank/invalid kind must redirect with an error, never fall through
    // to createAgent with harness === undefined (which silently hires a native agent).
    assert.match(
      body,
      /if\s*\(runtimeRaw\s*===\s*'external'\)\s*\{/,
      'harness parsing is gated on the external radio',
    );
    const rejectAt = body.search(
      /harnessKind\s*!==\s*'hermes'\s*&&\s*harnessKind\s*!==\s*'opencode'/,
    );
    assert.ok(rejectAt > 0, 'blank/invalid kind is rejected server-side');
    const assignAt = body.indexOf('harness = {');
    assert.ok(assignAt > rejectAt, 'the reject happens before any bind is built');
    assert.match(
      body.slice(rejectAt, assignAt),
      /redirect\(\s*`\/agent\/new\?error=/,
      'the rejection surfaces as the hire-form error banner',
    );
    // A kind supplied without the external radio must not create an external row.
    assert.doesNotMatch(
      body,
      /if\s*\(harnessKind\s*===\s*'hermes'/,
      'kind alone never builds a bind — the external radio is required',
    );
  });

  it('the form offers the three-way runtime choice and the connection fields', () => {
    const markup = stripComments(PAGE);
    for (const value of ['agent', 'harness', 'external']) {
      assert.ok(markup.includes(`value="${value}"`), `runtimeType radio ${value} exists`);
    }
    assert.ok(markup.includes('<HarnessConnectionFields'), 'form renders HarnessConnectionFields');
    assert.ok(markup.includes('<HideWhenExternalHarness'), 'form hides native-only fields when external');
  });

  it('connection fields post the bind field names hireAgent parses', () => {
    for (const field of [
      'harnessKind',
      'harnessMode',
      'harnessCommand',
      'harnessLocalBaseUrl',
      'harnessBaseUrl',
      'harnessApiToken',
      'harnessCallbackBaseUrl',
    ]) {
      assert.ok(FIELDS.includes(`"${field}"`), `HarnessConnectionFields renders name="${field}"`);
    }
    assert.ok(FIELDS.includes('testHarnessConnectionAction'), 'Test connection button calls the action');
  });

  it('instruction bundles hide themselves when external is selected', () => {
    const code = stripComments(INSTRUCTIONS);
    assert.ok(code.includes('useExternalHarnessSelected'), 'instruction fields watch the runtime radios');
    assert.match(code, /if\s*\(external\)\s*return\s+null/, 'instruction fields render nothing when external');
  });
});
