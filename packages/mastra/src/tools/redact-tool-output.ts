import { redactAgentSecretsDeep } from '@tourbillon/shared';
import { scrubKnownSecretValues } from '../observability/secret-value-redaction';

type ExecutableTool = { execute?: (...args: unknown[]) => unknown };

const WRAPPED = Symbol.for('tourbillon.agentSecretRedaction');

/**
 * #100: Single choke point for agent-facing tool output. Every tool handed to an agent
 * (control-plane, role/roster, assignable, MCP, skill, discovery tools) goes through
 * assembleAgentTools → here, so any result carrying agent credentials returns key names
 * only (`{ KEY: '[redacted]' }`) and never values. Known secret values that appear outside
 * those fields (a note, a comment, a stringified blob) are scrubbed too, before the result
 * is handed back to the model or written into stored messages. A new read tool cannot skip
 * this. Tools are cloned, never mutated (module-level tool singletons are shared).
 */
export function withAgentSecretRedaction<T extends Record<string, unknown>>(tools: T): T {
  const out: Record<string, unknown> = {};
  for (const [name, tool] of Object.entries(tools)) {
    out[name] = wrapTool(tool);
  }
  return out as T;
}

function wrapTool(tool: unknown): unknown {
  if (!tool || typeof tool !== 'object') return tool;
  const t = tool as ExecutableTool & { [WRAPPED]?: true };
  if (typeof t.execute !== 'function' || t[WRAPPED]) return tool;

  const original = t.execute;
  const clone = Object.assign(Object.create(Object.getPrototypeOf(tool)), tool) as ExecutableTool & {
    [WRAPPED]?: true;
  };
  clone.execute = async function redactedExecute(this: unknown, ...args: unknown[]) {
    const result = await original.apply(this ?? tool, args);
    // Structural redaction first (no registry needed), then known-value scrub so a secret
    // that leaked into free text never becomes model context or a stored message.
    return scrubKnownSecretValues(redactAgentSecretsDeep(result));
  };
  Object.defineProperty(clone, WRAPPED, { value: true, enumerable: false });
  return clone;
}
