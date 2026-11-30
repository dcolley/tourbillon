/**
 * #115: `requestConfirmation` POSTs `{ type: 'request_confirmation', question, context }` here.
 *
 * This is an issue-thread yes/no ask. The agent then sets `in_review` and assigns a reviewer
 * itself (tool description). It is not a board approval: `createApproval` halts the issue
 * (`blocked` + `boardApprovalId`), and the follow-up `in_review` update would 409.
 *
 * There is no interactions table. The ask is an `activity_log` row on the issue — the same
 * store as comments, which is the thread of record — so nothing new is migrated. `details.comment`
 * is what the comment reader shows.
 */
import { NextRequest, NextResponse } from 'next/server';
import { db, issues, agents, activityLog } from '@tourbillon/db';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import { authenticateAgentToken } from '@/lib/auth/agent-token-auth';
import { authenticatedRunId } from '@/lib/auth/run-id-header';
import { logAgentApiRequest, logAgentApiResponse, summarizeBody } from '@/lib/agent-api-trace';

const requestConfirmationSchema = z.object({
  type: z.literal('request_confirmation'),
  question: z.string().trim().min(1),
  context: z.string(),
});

function confirmationComment(question: string, context: string): string {
  const lines = [`🛑 Awaiting confirmation: ${question}`];
  const background = context.trim();
  if (background) lines.push(`Context: ${background}`);
  return lines.join('\n');
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ issueId: string }> },
) {
  const { issueId } = await params;
  const token = req.headers.get('authorization')?.replace('Bearer ', '');
  if (!token) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  const runCtx = await authenticateAgentToken(token);
  if (!runCtx) return NextResponse.json({ error: 'Invalid token' }, { status: 401 });

  // #114: the signed run is the actor. A mismatched X-Paperclip-Run-Id is not a credential.
  const runIdCheck = authenticatedRunId(req.headers, runCtx);
  if (runIdCheck.denied) return runIdCheck.denied;
  const runId = runIdCheck.runId;

  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 });
  }

  logAgentApiRequest(`/api/issues/${issueId}/interactions`, 'POST', runCtx, {
    issueId,
    body: summarizeBody(raw),
  });

  const parsed = requestConfirmationSchema.safeParse(raw);
  if (!parsed.success) {
    logAgentApiResponse(`/api/issues/${issueId}/interactions`, 'POST', runCtx, 400, { issueId });
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 });
  }

  const issue = await db.query.issues.findFirst({ where: eq(issues.id, issueId) });
  if (!issue) {
    logAgentApiResponse(`/api/issues/${issueId}/interactions`, 'POST', runCtx, 404, { issueId });
    return NextResponse.json({ error: 'Not found' }, { status: 404 });
  }
  // Issue lives in another company than the token.
  if (issue.companyId !== runCtx.companyId) {
    logAgentApiResponse(`/api/issues/${issueId}/interactions`, 'POST', runCtx, 403, { issueId });
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  // Defence in depth: the agent row must belong to the token's company (and therefore the issue's).
  const agent = await db.query.agents.findFirst({
    where: and(eq(agents.id, runCtx.agentId), eq(agents.companyId, runCtx.companyId)),
  });
  if (!agent || agent.companyId !== issue.companyId) {
    logAgentApiResponse(`/api/issues/${issueId}/interactions`, 'POST', runCtx, 403, {
      issueId,
      error: 'agent_company_mismatch',
    });
    return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
  }

  const { question, context } = parsed.data;
  const comment = confirmationComment(question, context);
  const [entry] = await db
    .insert(activityLog)
    .values({
      companyId: issue.companyId,
      actorType: 'agent',
      actorId: runCtx.agentId,
      actorName: agent.name,
      action: 'issue.confirmation_requested',
      entityType: 'issue',
      entityId: issue.id,
      details: {
        type: 'request_confirmation',
        question,
        context,
        status: 'pending',
        comment,
        body: comment,
        runId,
      },
    })
    .returning();

  const interaction = {
    id: entry.id,
    issueId: issue.id,
    companyId: issue.companyId,
    type: 'request_confirmation' as const,
    question,
    context,
    status: 'pending' as const,
    requestedByAgentId: runCtx.agentId,
    createdAt: entry.createdAt.toISOString(),
  };

  logAgentApiResponse(`/api/issues/${issueId}/interactions`, 'POST', runCtx, 201, {
    issueId,
    interactionId: interaction.id,
  });
  return NextResponse.json(interaction, { status: 201 });
}
