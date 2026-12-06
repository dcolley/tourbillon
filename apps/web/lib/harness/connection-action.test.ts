/**
 * #281 connection-test action pins:
 *  - non-board callers are rejected before any work (requireBoardSession throws).
 *  - saved mode reads the stored bind; agent must belong to the active company.
 *  - draft mode tests the form's bind; blank token falls back to the stored token.
 *  - nothing to test ⇒ clear error, engine never invoked.
 * Real action module; @tourbillon/db, ../company and the engine are mocked.
 */
import { describe, it, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

type StoredRow = { id: string; companyId: string; adapterConfig: Record<string, unknown> | null };

let row: StoredRow | null;
let boardOk: boolean;
let companyAccessError: boolean;
let engineCalls: Array<{ rawBind: unknown; tokenOverride?: string }>;

const ENGINE_OK = { results: [{ probe: 'callback' as const, status: 'ok' as const, detail: 'fine' }] };

describe('testHarnessConnectionAction', () => {
  let testHarnessConnectionAction: typeof import('./connection-action').testHarnessConnectionAction;

  before(async () => {
    const Module = require('module');
    const originalRequire = Module.prototype.require;
    Module.prototype.require = function (this: { filename?: string }, id: string) {
      const fromAction = this.filename?.endsWith('/lib/harness/connection-action.ts');
      if (fromAction && id === '@tourbillon/db') {
        return {
          agents: { id: 'id' },
          db: { query: { agents: { findFirst: async () => (row ? { ...row } : undefined) } } },
        };
      }
      if (fromAction && id === 'drizzle-orm') return { eq: () => ({}) };
      if (fromAction && id === '../company') {
        return {
          requireBoardSession: async () => {
            if (!boardOk) throw new Error('board session required');
          },
          getActiveCompany: async () => ({ id: 'company-1' }),
          assertCompanyAccess: (entityCompanyId: string, activeCompanyId: string) => {
            if (companyAccessError || entityCompanyId !== activeCompanyId) {
              throw new Error('forbidden: entity belongs to another company');
            }
          },
        };
      }
      if (fromAction && id === './connection-test') {
        return {
          testHarnessConnection: async (rawBind: unknown, options: { tokenOverride?: string }) => {
            engineCalls.push({ rawBind, tokenOverride: options.tokenOverride });
            return ENGINE_OK;
          },
        };
      }
      return originalRequire.apply(this, arguments as unknown as [string]);
    };
    ({ testHarnessConnectionAction } = await import('./connection-action'));
  });

  beforeEach(() => {
    row = {
      id: 'agent-1',
      companyId: 'company-1',
      adapterConfig: { harness: 'hermes', mode: 'remote', harnessBaseUrl: 'https://h.example.ts.net', apiToken: 'storedtoken000000000000' },
    };
    boardOk = true;
    companyAccessError = false;
    engineCalls = [];
  });

  it('rejects non-board callers before doing any work', async () => {
    boardOk = false;
    await assert.rejects(() => testHarnessConnectionAction({ agentId: 'agent-1' }), /board session required/);
    assert.equal(engineCalls.length, 0);
  });

  it('saved mode tests the stored bind with its stored token', async () => {
    const out = await testHarnessConnectionAction({ agentId: 'agent-1' });
    assert.deepEqual(out, { ok: true, results: ENGINE_OK.results });
    assert.equal(engineCalls.length, 1);
    assert.deepEqual(engineCalls[0]!.rawBind, row!.adapterConfig);
    assert.equal(engineCalls[0]!.tokenOverride, 'storedtoken000000000000');
  });

  it('draft mode tests the form bind; blank token falls back to the stored token', async () => {
    const draft = { harness: 'hermes', mode: 'remote', harnessBaseUrl: 'https://draft.example.ts.net' };
    const out = await testHarnessConnectionAction({ agentId: 'agent-1', bind: draft, tokenOverride: '   ' });
    assert.equal(out.ok, true);
    assert.deepEqual(engineCalls[0]!.rawBind, draft, 'draft bind wins over stored bind');
    assert.equal(engineCalls[0]!.tokenOverride, 'storedtoken000000000000');
  });

  it('draft tokenOverride beats the stored token', async () => {
    const draft = { harness: 'hermes', mode: 'remote', harnessBaseUrl: 'https://draft.example.ts.net' };
    await testHarnessConnectionAction({ agentId: 'agent-1', bind: draft, tokenOverride: 'freshtypedtoken00000000' });
    assert.equal(engineCalls[0]!.tokenOverride, 'freshtypedtoken00000000');
  });

  it('unknown agent ⇒ clear error, engine untouched', async () => {
    row = null;
    const out = await testHarnessConnectionAction({ agentId: 'missing' });
    assert.deepEqual(out, { ok: false, error: 'Agent not found.' });
    assert.equal(engineCalls.length, 0);
  });

  it('cross-company agent is refused', async () => {
    row = { ...row!, companyId: 'other-company' };
    await assert.rejects(() => testHarnessConnectionAction({ agentId: 'agent-1' }), /another company/);
    assert.equal(engineCalls.length, 0);
  });

  it('nothing to test ⇒ error without invoking the engine', async () => {
    const out = await testHarnessConnectionAction({});
    assert.equal(out.ok, false);
    assert.match((out as { error: string }).error, /Nothing to test/);
    assert.equal(engineCalls.length, 0);
  });

  it('agent without a bind (native) ⇒ error, engine untouched', async () => {
    row = { id: 'agent-1', companyId: 'company-1', adapterConfig: {} };
    const out = await testHarnessConnectionAction({ agentId: 'agent-1' });
    assert.equal(out.ok, false);
    assert.match((out as { error: string }).error, /Nothing to test/);
    assert.equal(engineCalls.length, 0);
  });
});
