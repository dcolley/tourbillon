import { NextRequest, NextResponse } from 'next/server';
import { resolveChatAgent, ChatAgentError } from '@/lib/chat';
import { chatErrorResponse } from '@/lib/chat/route-helpers';
import { getChatTask } from '@tourbillon/db';

/**
 * TB-384-FIX2 partial E: the scoped read behind "Show full result". The task is resolved
 * through the AGENT's own scope (companyId + agentId come from the resolved agent, never
 * from request parameters), so this route can only ever surface a task of this very
 * agent — another agent's id, even in the same company, answers 404 like getMyTask does.
 * The stored result was capped and redacted at write time (prepareStoredChatTaskResult);
 * it is returned unchanged so the user sees exactly what the agent recorded.
 */
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ agentId: string; taskId: string }> },
) {
  try {
    const { agentId: agentKey, taskId } = await params;
    if (!taskId) throw new ChatAgentError('Task id is required', 400);
    const agent = await resolveChatAgent(agentKey);
    const task = await getChatTask({ companyId: agent.companyId, agentId: agent.id }, { id: taskId });
    if (!task) throw new ChatAgentError('Task not found', 404);
    return NextResponse.json({
      id: task.id,
      title: task.title,
      status: task.status,
      result: task.result ?? null,
    });
  } catch (err) {
    return chatErrorResponse(err);
  }
}
