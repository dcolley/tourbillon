import Link from 'next/link';
import { notFound } from 'next/navigation';
import {
  getHeartbeatRun,
  getHeartbeatTaskId,
  heartbeatJobListState,
} from '@/lib/heartbeats';
import {
  getJobLiveSnapshot,
  type JobState,
} from '@/lib/jobs';
import { JobDetailLive } from '../../jobs/[queue]/[jobId]/job-detail-live';
import { ChatPageContext } from '@/components/chat/chat-page-context';
import { OpenInChatButton } from '@/components/chat/open-in-chat-button';
import { HeartbeatRunHeaderActions } from './heartbeat-run-header-actions';
import { HeartbeatRunStatusLive } from './heartbeat-run-status-live';
import { HeartbeatRunQueryToast } from './heartbeat-run-query-toast';
import { requireBoardSession, getActiveCompany } from '@/lib/company';
import { wakeContextSummary } from '@/lib/wake-context-summary';

async function dismissHeartbeatAction(_formData: FormData) {
  'use server';
  await requireBoardSession();
  // Heartbeat runs are immutable audit rows — no queue-level retry/remove here.
  // Failed runs offer "Retry in new heartbeat" in the page header instead
  // (starts a NEW run; this failed row is never rewritten).
}

export default async function HeartbeatRunPage({
  params,
  searchParams,
}: {
  params: Promise<{ runId: string }>;
  searchParams: Promise<{ error?: string; killed?: string }>;
}) {
  const { runId } = await params;
  const { error, killed } = await searchParams;
  // TB-386 (soft S3): the run must belong to the ACTIVE company, not just to whoever
  // knows the run id. Without this a board session of company A could SSR company B's
  // run status into the header via getHeartbeatRun (id-only lookup); the poller would
  // then 404 forever and keep showing the foreign status.
  const company = await getActiveCompany();
  const detail = await getHeartbeatRun(runId);
  if (!detail) notFound();
  if (detail.run.companyId !== company.id) notFound();

  const liveSnapshot = await getJobLiveSnapshot('heartbeat', runId);
  if (!liveSnapshot) notFound();

  const { run, agent } = detail;
  const taskId = getHeartbeatTaskId(run);
  const listState = heartbeatJobListState(run) as JobState;
  const wakeContextLine = wakeContextSummary(run.contextSnapshot);

  return (
    <div className="p-6 space-y-6 max-w-6xl">
      <HeartbeatRunQueryToast runId={runId} error={error} killed={killed} />
      <ChatPageContext
        contextType="heartbeat"
        contextId={run.id}
        contextTitle={`Heartbeat ${run.id.slice(0, 8)}`}
        defaultAgentId={agent?.id}
        defaultAgentName={agent?.name}
      />
      <div>
        <div className="flex items-center justify-between">
          <div className="flex-1">
            <Link
              href="/jobs/heartbeat"
              className="text-sm text-muted-foreground hover:text-foreground"
            >
              ← Back to heartbeats
            </Link>
            <div className="mt-2 flex items-center gap-3">
              <h1 className="text-2xl font-bold tracking-tight">Heartbeat</h1>
              {/* #385: live run-status badge in the header so it stays visible on
                  both the Overview and Observability tabs. */}
              <HeartbeatRunStatusLive runId={run.id} initialStatus={run.status} />
            </div>
            <p className="font-mono text-sm text-muted-foreground mt-1 break-all">{run.id}</p>
            <p className="text-muted-foreground">
              {agent ? (
                <>
                  <Link
                    href={`/agent/${agent.urlKey}`}
                    className="hover:text-foreground underline-offset-4 hover:underline"
                  >
                    {agent.name}
                  </Link>
                  {` · ${run.invocationSource}`}
                </>
              ) : (
                run.invocationSource
              )}
            </p>
            {taskId && (
              <p className="text-sm mt-1">
                <Link href={`/issue/${taskId}`} className="text-muted-foreground hover:underline">
                  Linked issue
                </Link>
              </p>
            )}
          </div>
          <div className="flex items-center gap-2">
            <OpenInChatButton
              agentUrlKey={agent?.urlKey}
              agentName={agent?.name}
              contextType="heartbeat"
              contextId={run.id}
              contextTitle={`Heartbeat ${run.id.slice(0, 8)}`}
            />
            <HeartbeatRunHeaderActions
              runId={run.id}
              companyId={run.companyId}
              status={run.status}
            />
          </div>
        </div>
      </div>

      {run.errorText && (
        <div className="rounded-md border border-destructive/50 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {run.errorText}
        </div>
      )}

      <JobDetailLive
        queue="heartbeat"
        jobId={runId}
        listState={listState}
        initial={liveSnapshot}
        retryJobAction={dismissHeartbeatAction}
        removeJobAction={dismissHeartbeatAction}
      />

      <section className="space-y-2">
        <h2 className="text-sm font-semibold">Context</h2>
        {wakeContextLine && (
          <p className="text-xs text-muted-foreground" data-testid="wake-context-summary">
            {wakeContextLine}
          </p>
        )}
        <pre className="border rounded-lg p-4 text-xs font-mono overflow-x-auto bg-muted/30">
          {JSON.stringify(run.contextSnapshot, null, 2)}
        </pre>
      </section>
    </div>
  );
}
