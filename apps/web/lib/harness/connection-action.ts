'use server';

/**
 * #281 — "Test connection" server action for external-harness agents.
 *
 * Two modes:
 * - Draft: the form sends its current (unsaved) bind; a blank token falls back to the
 *   stored bind's token when an agentId is also given (edit-without-retype).
 * - Saved: only agentId; the stored adapterConfig is tested as-is.
 *
 * Advisory: never writes to the DB, never persists anything, and probe results carry no
 * token values (enforced by the shared classifiers).
 */
import { eq } from 'drizzle-orm';
import { db, agents } from '@tourbillon/db';
import { requireBoardSession, getActiveCompany, assertCompanyAccess } from '../company';
import { testHarnessConnection, type HarnessProbeResult } from './connection-test';

export interface HarnessConnectionTestInput {
  /** Saved agent's DB id — required to test a stored bind or fall back to its token. */
  agentId?: string;
  /** Draft bind straight from the form (create flow or unsaved edits). */
  bind?: Record<string, unknown>;
  /** Token typed into a draft form. Blank/omitted = use the stored token if any. */
  tokenOverride?: string;
}

export type HarnessConnectionTestActionOutcome =
  | { ok: true; results: HarnessProbeResult[] }
  | { ok: false; error: string };

export async function testHarnessConnectionAction(
  input: HarnessConnectionTestInput,
): Promise<HarnessConnectionTestActionOutcome> {
  await requireBoardSession();

  let rawBind = input.bind;
  let storedToken: string | undefined;

  if (input.agentId) {
    const company = await getActiveCompany();
    const row = await db.query.agents.findFirst({ where: eq(agents.id, input.agentId) });
    if (!row) return { ok: false, error: 'Agent not found.' };
    assertCompanyAccess(row.companyId, company.id);
    const stored = row.adapterConfig as Record<string, unknown> | null;
    if (!rawBind) rawBind = stored ?? undefined;
    const token = stored?.apiToken;
    if (typeof token === 'string' && token) storedToken = token;
  }

  if (!rawBind || typeof rawBind.harness !== 'string') {
    return { ok: false, error: 'Nothing to test yet — pick Hermes or OpenCode and fill in the connection.' };
  }

  const { results } = await testHarnessConnection(rawBind, {
    tokenOverride: input.tokenOverride?.trim() || storedToken,
  });
  return { ok: true, results };
}
