/**
 * #281 — External-harness agent kind.
 *
 * An agent bound to an EXTERNAL harness (Hermes / OpenCode) keeps `adapterType =
 * 'harness_local'` (the shipped binds live in `agents.adapterConfig` jsonb — see
 * ./hermes-harness.ts and ./opencode-harness.ts). The UI therefore can't tell an
 * external harness apart from the in-product Mastra harness by `adapterType` alone:
 * this module derives the KIND from the row fields without a migration.
 *
 * The discriminator is strict on purpose: a malformed/partial bind is NOT an external
 * agent for UI purposes (the wake path fails closed on it separately, loudly).
 */
import { isHarnessAdapter } from './agent-runtime';
import { hermesHarnessBindSchema, HERMES_HARNESS_KIND } from './hermes-harness';
import { opencodeHarnessBindSchema, OPENCODE_HARNESS_KIND } from './opencode-harness';

/** The external harness families this product binds to. */
export const EXTERNAL_HARNESS_KINDS = [HERMES_HARNESS_KIND, OPENCODE_HARNESS_KIND] as const;
export type ExternalHarnessKind = (typeof EXTERNAL_HARNESS_KINDS)[number];

/**
 * Which external harness (if any) this agent row is bound to.
 * Returns the kind only when `adapterType` is the harness adapter AND `adapterConfig`
 * validates as a complete Hermes/OpenCode bind; null for native agents, the in-product
 * harness (adapterConfig `{ provider }`), or a malformed bind.
 */
export function externalHarnessKindFromAgentFields(
  adapterType: string,
  adapterConfig: unknown,
): ExternalHarnessKind | null {
  if (!isHarnessAdapter(adapterType)) return null;
  if (!adapterConfig || typeof adapterConfig !== 'object' || Array.isArray(adapterConfig)) return null;
  const harness = (adapterConfig as Record<string, unknown>).harness;
  if (harness === HERMES_HARNESS_KIND) {
    return hermesHarnessBindSchema.safeParse(adapterConfig).success ? HERMES_HARNESS_KIND : null;
  }
  if (harness === OPENCODE_HARNESS_KIND) {
    return opencodeHarnessBindSchema.safeParse(adapterConfig).success ? OPENCODE_HARNESS_KIND : null;
  }
  return null;
}

/** Convenience wrapper for boolean kind checks (tab hiding, server guards). */
export function isExternalHarnessAgent(adapterType: string, adapterConfig: unknown): boolean {
  return externalHarnessKindFromAgentFields(adapterType, adapterConfig) !== null;
}

/** Human label for the detail page "Agent type" card. */
export function externalHarnessLabel(kind: ExternalHarnessKind): string {
  return kind === HERMES_HARNESS_KIND ? 'External harness — Hermes' : 'External harness — OpenCode';
}
