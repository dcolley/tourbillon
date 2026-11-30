/**
 * #110: authenticate an agent run/chat token for a route handler.
 *
 * 1. Signature (constant time) + version + expiry via validateRunToken (no DB).
 * 2. DB checks:
 *    - both: the agent row exists in the token's company and is not archived (#120: an agent
 *      archived mid-run loses its run token at once, not when the run ends or the token expires).
 *      Archive does not cancel the heartbeat row; the token is refused while that row is still
 *      'running'.
 *    - run token: heartbeat_runs row exists, status is 'running', and its agentId/companyId match
 *      the token. Status 'paused' (active=false) is not a run-token check; main already accepts
 *      that token while the run is 'running', and this gate does not add a refusal.
 *    - chat token: chatSessionId is the agent's chat session (`chat-<agentId>`), and the agent is
 *      not deactivated (#116: status 'paused', the active=false write). Timer-paused agents stay
 *      status 'active' with heartbeat.enabled false and keep chat. pending_approval is not a
 *      token decision; those agents keep chat (current behaviour).
 * Returns the payload or null (callers answer 401). Never logs the token.
 * No/short TOURBILLON_AGENT_TOKEN_SECRET: logs the config error (see agent-token-config.ts), returns null.
 */
import { db, agents, heartbeatRuns } from '@tourbillon/db';
import { and, eq } from 'drizzle-orm';
import { chatSessionIdForAgent } from '@tourbillon/shared/agent-token';
import { validateRunToken, type RunTokenPayload } from './run-token';
import { isAgentTokenSecretConfigured, logAgentTokenConfigError } from './agent-token-config';

export async function authenticateAgentToken(
  token: string | null | undefined,
): Promise<RunTokenPayload | null> {
  if (!token) return null;
  if (!isAgentTokenSecretConfigured()) {
    logAgentTokenConfigError('agent API');
    return null;
  }
  const payload = validateRunToken(token);
  if (!payload) return null;

  try {
    const agent = await db.query.agents.findFirst({
      where: and(eq(agents.id, payload.agentId), eq(agents.companyId, payload.companyId)),
    });
    if (!agent) return null;
    // #120: archived agents are refused for run and chat tokens alike (401 at every caller),
    // including while their heartbeat run is still 'running'.
    if (agent.status === 'archived') return null;

    if (payload.kind === 'chat') {
      // #116: deactivated (status 'paused') loses chat. Not `status !== 'active'`: pending_approval
      // is also not active, and token auth does not decide that case.
      if (agent.status === 'paused') return null;
      if (payload.runId !== chatSessionIdForAgent(agent.id)) return null;
      return payload;
    }

    const run = await db.query.heartbeatRuns.findFirst({
      where: eq(heartbeatRuns.id, payload.runId),
    });
    if (!run) return null;
    if (run.status !== 'running') return null;
    if (run.agentId !== payload.agentId || run.companyId !== payload.companyId) return null;
    return payload;
  } catch {
    return null;
  }
}

/** Bearer token from an Authorization header value. */
export function bearerToken(authorization: string | null | undefined): string | null {
  const t = authorization?.replace(/^Bearer\s+/i, '').trim();
  return t ? t : null;
}
