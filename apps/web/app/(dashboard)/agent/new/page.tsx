import Link from 'next/link';
import { redirect } from 'next/navigation';
import { db, agents } from '@tourbillon/db';
import { desc, eq } from 'drizzle-orm';
import { getActiveCompany, getActiveCompanyOrNull, requireBoardSession } from '@/lib/company';
import {
  AgentValidationError,
  AGENT_ROLE_OPTIONS,
  createAgent,
  type CreateAgentHarnessInput,
} from '@/lib/agents';
import { AgentInstructionFields } from './agent-instruction-fields';
import { HarnessConnectionFields, HideWhenExternalHarness } from '../harness-connection-fields';

async function hireAgent(formData: FormData) {
  'use server';
  await requireBoardSession();

  const reportsToId = formData.get('reportsToId') as string | null;
  const runtimeRaw = (formData.get('runtimeType') as string) || 'agent';
  const harnessKind = ((formData.get('harnessKind') as string) || '').trim();
  let harness: CreateAgentHarnessInput | undefined;
  if (runtimeRaw === 'external') {
    // #281 review: the external selection must never silently degrade into a
    // native hire — an external agent without a valid kind is a validation error.
    if (harnessKind !== 'hermes' && harnessKind !== 'opencode') {
      redirect(`/agent/new?error=${encodeURIComponent('Choose a harness — Hermes or OpenCode — for an external agent.')}`);
    }
    const text = (name: string) => ((formData.get(name) as string) || '').trim() || undefined;
    harness = {
      kind: harnessKind,
      mode: (formData.get('harnessMode') as string) === 'remote' ? 'remote' : 'local',
      command: text('harnessCommand'),
      localBaseUrl: text('harnessLocalBaseUrl'),
      harnessBaseUrl: text('harnessBaseUrl'),
      apiToken: text('harnessApiToken'),
      callbackBaseUrl: text('harnessCallbackBaseUrl'),
    };
  }
  let created;
  try {
    created = await createAgent({
      name: formData.get('name') as string,
      title: formData.get('title') as string,
      role: formData.get('role') as string,
      urlKey: (formData.get('urlKey') as string) || undefined,
      reportsToId: reportsToId || null,
      runtimeType: runtimeRaw === 'harness' ? 'harness' : 'agent',
      codeExecutionEnabled: formData.get('codeExecutionEnabled') === 'on',
      instructionsBundleSoulMd: (formData.get('instructionsBundleSoulMd') as string) || undefined,
      instructionsBundleAgentsMd: (formData.get('instructionsBundleAgentsMd') as string) || undefined,
      harness,
    });
  } catch (err) {
    if (err instanceof AgentValidationError) {
      redirect(`/agent/new?error=${encodeURIComponent(err.message)}`);
    }
    throw err;
  }

  redirect(`/agent/${created.urlKey}`);
}

export default async function NewAgentPage({
  searchParams,
}: {
  searchParams: { error?: string };
}) {
  const company = await getActiveCompanyOrNull();
  if (!company) return null;
  const existingAgents = await db
    .select()
    .from(agents)
    .where(eq(agents.companyId, company.id))
    .orderBy(desc(agents.createdAt));
  const error = searchParams.error ? decodeURIComponent(searchParams.error) : null;

  return (
    <div className="p-6 max-w-lg space-y-6">
      <div>
        <Link href="/agent" className="text-sm text-muted-foreground hover:text-foreground">
          ← Back to agents
        </Link>
        <h1 className="text-2xl font-bold tracking-tight mt-2">Hire Agent</h1>
        <p className="text-muted-foreground">Add a new agent to your company roster.</p>
      </div>

      {error && (
        <div className="rounded-md border border-destructive/50 bg-destructive/10 px-4 py-3 text-sm text-destructive">
          {error}
        </div>
      )}

      <form action={hireAgent} className="space-y-4">
        <div className="space-y-1.5">
          <label htmlFor="name" className="text-sm font-medium">
            Name
          </label>
          <input
            id="name"
            name="name"
            type="text"
            required
            placeholder="Alex"
            className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="title" className="text-sm font-medium">
            Title
          </label>
          <input
            id="title"
            name="title"
            type="text"
            required
            placeholder="Chief Technology Officer"
            className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
          />
        </div>

        <div className="space-y-1.5">
          <label htmlFor="role" className="text-sm font-medium">
            Role
          </label>
          <select
            id="role"
            name="role"
            required
            defaultValue="engineer"
            className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
          >
            {AGENT_ROLE_OPTIONS.map((role) => (
              <option key={role.value} value={role.value}>
                {role.label}
              </option>
            ))}
          </select>
        </div>

        <div className="space-y-1.5 rounded-md border border-input p-3">
          <span className="text-sm font-medium">Code &amp; execution</span>
          <p className="text-xs text-muted-foreground mb-2">
            Runtime type and sandbox access are configured together. Engineer and QA roles enable code
            execution by default.
          </p>
          <div className="space-y-2">
            <label className="flex items-start gap-2 cursor-pointer">
              <input
                type="radio"
                name="runtimeType"
                value="agent"
                defaultChecked
                className="mt-1"
              />
              <span>
                <span className="text-sm font-medium">Agent</span>
                <span className="block text-xs text-muted-foreground">
                  Standard heartbeat with durable resume — good for quick scripts and tests
                </span>
              </span>
            </label>
            <label className="flex items-start gap-2 cursor-pointer">
              <input
                type="radio"
                name="runtimeType"
                value="harness"
                className="mt-1"
              />
              <span>
                <span className="text-sm font-medium">Harness</span>
                <span className="block text-xs text-muted-foreground">
                  Mastra harness with persistent threads — better for multi-heartbeat coding on one issue
                </span>
              </span>
            </label>
            <label className="flex items-start gap-2 cursor-pointer">
              <input
                type="radio"
                name="runtimeType"
                value="external"
                className="mt-1"
              />
              <span>
                <span className="text-sm font-medium">External harness</span>
                <span className="block text-xs text-muted-foreground">
                  Connect a Hermes or OpenCode agent running outside Tourbillon — it keeps its own
                  model and tools, and reports back through the gated callback surface
                </span>
              </span>
            </label>
          </div>
          <HideWhenExternalHarness>
            <label className="flex items-start gap-2 cursor-pointer mt-3 pt-3 border-t">
              <input
                type="checkbox"
                name="codeExecutionEnabled"
                defaultChecked
                className="mt-0.5 rounded border-input"
              />
              <span>
                <span className="text-sm font-medium">Code execution</span>
                <span className="block text-xs text-muted-foreground">
                  Isolated sandbox shell and file tools (mastra_workspace_execute_command). Separate from
                  the company shared workspace.
                </span>
              </span>
            </label>
          </HideWhenExternalHarness>
        </div>

        <HarnessConnectionFields />

        <div className="space-y-1.5">
          <label htmlFor="urlKey" className="text-sm font-medium">
            Agent ID
          </label>
          <input
            id="urlKey"
            name="urlKey"
            type="text"
            placeholder="ben"
            className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm font-mono"
          />
          <p className="text-xs text-muted-foreground">
            Short slug for the agent URL, e.g. <span className="font-mono">/agent/ben</span>.
            Auto-generated from name if blank.
          </p>
        </div>

        {existingAgents.length > 0 && (
          <div className="space-y-1.5">
            <label htmlFor="reportsToId" className="text-sm font-medium">
              Reports to
            </label>
            <select
              id="reportsToId"
              name="reportsToId"
              defaultValue=""
              className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
            >
              <option value="">None</option>
              {existingAgents.map((agent) => (
                <option key={agent.id} value={agent.id}>
                  {agent.name} ({agent.title})
                </option>
              ))}
            </select>
          </div>
        )}

        <AgentInstructionFields />

        <div className="flex gap-3 pt-2">
          <button
            type="submit"
            className="inline-flex items-center justify-center rounded-md bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:bg-primary/90"
          >
            Hire Agent
          </button>
          <Link
            href="/agent"
            className="inline-flex items-center justify-center rounded-md border border-border px-4 py-2 text-sm font-medium hover:bg-accent"
          >
            Cancel
          </Link>
        </div>
      </form>
    </div>
  );
}
