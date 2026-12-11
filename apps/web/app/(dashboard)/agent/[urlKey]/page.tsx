import Link from 'next/link';
import { notFound } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { db, agents, heartbeatRuns } from '@tourbillon/db';
import { eq, desc } from 'drizzle-orm';
import type { AgentRuntimeConfig, ObservationalMemorySettings } from '@tourbillon/shared';
import { modelProviderOverridesFromAgent, resolveModelProviderConfig, isAgentBudgetEnforced, isAgentBudgetExceeded, agentRuntimeLabel, agentRuntimeFromAdapter, resolveAssignedTools, modelSettingsFromFormData, isCodeExecutionAvailable, formatExecutionWorkspacePathPreview, parseCompanySettings } from '@tourbillon/shared';
import { AgentValidationError, AGENT_ROLE_OPTIONS, getAgentByUrlKey, listAgentsByUrlKey, updateAgentRuntimeConfig, updateAgentCapabilities, updateAgentBudget, updateAgentInstructions, updateAgentModel, updateAgentModelSettings, updateAgentProfile, updateAgentCodeExecution, updateAgentHarnessConnection, cloneAgent, suggestCloneUrlKey } from '@/lib/agents';
import { agentAvatarFromRuntimeConfig } from '@tourbillon/shared/agent-avatar';
import { externalHarnessKindFromAgentFields, externalHarnessLabel } from '@tourbillon/shared/harness-agent';
import { AgentAvatar } from '@/components/assistant/agent-avatar';
import { parseCodeExecutionFormData } from '@/lib/code-execution-config';
import { actionError, actionSuccess, type ActionResult } from '@/lib/action-result';
import { AgentDisambiguation } from '@/components/agent-disambiguation';
import { DeepLinkCompanySync } from '@/components/deep-link-company-sync';
import { ActionForm, ActionSubmitButton } from '@/components/action-form';
import { getCompanyById, requireBoardSession } from '@/lib/company';
import { parseCompanyIdFromSearchParams } from '@/lib/company-link';
import { deleteAgentAction, updateAgentRoleAction } from '../actions';
import { getLlmProviderRecordById, isLlmProviderOnForCompany, listLlmProvidersForCompanyPicker } from '@/lib/llm-providers';
import { redactBaseURL } from '@/lib/provider-safety';
import { AgentModelForm } from './agent-model-form';
import { AgentModelSettingsForm } from './agent-model-settings-form';
import { AgentConnectionForm } from './agent-connection-form';
import { getInFlightHeartbeatRun, heartbeatJobHref } from '@/lib/heartbeats';
import { listRoutinesForAgent, setRoutineEnabled } from '@/lib/routines';
import { listGoalOptions } from '@/lib/goals';
import { listProjectOptions } from '@/lib/projects';
import { AgentDetailTabs } from './agent-detail-tabs';
import { AgentAvatarSection } from './agent-avatar-form';
import { updateAvatarConfig } from './update-avatar-action';
import { AgentOverviewConfigTabs } from './agent-overview-config-tabs';
import { AgentObservabilityTab } from './agent-observability-tab';
import { AgentMemoryTab } from './agent-memory-tab';
import { AgentMailTab } from './agent-mail-tab';
import { AgentCapabilitiesForm } from './agent-capabilities-form';
import { AgentCodeExecutionForm } from './agent-code-execution-form';
import { AgentHeartbeatForm } from './agent-heartbeat-form';
import { AgentHeartbeatHeaderActions } from './agent-heartbeat-header-actions';
import { AgentActiveChip } from './agent-active-chip';
import { canToggleAgentChip } from './agent-active-chip-logic';
import { AgentQueryToast } from './agent-query-toast';
import { AgentRoutineToggle } from './agent-routine-toggle';
import { AgentCloneForm } from './agent-clone-form';
import { AgentOmSettingsForm } from './agent-om-settings-form';
import { AgentSecretsForm } from './agent-secrets-form';
import { ChatPageContext } from '@/components/chat/chat-page-context';
import { OpenInChatButton } from '@/components/chat/open-in-chat-button';

async function updateHeartbeatConfig(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  'use server';
  await requireBoardSession();

  const { parseHeartbeatTimeoutSec, validateTimeoutConfig } = await import('@tourbillon/shared/timeout-config');

  const agentId = formData.get('agentId') as string;
  const enabled = formData.get('heartbeatEnabled') === 'on';
  const scheduleMode = (formData.get('scheduleMode') as 'interval' | 'cron') || 'interval';

  const heartbeat: Partial<AgentRuntimeConfig['heartbeat']> = {
    enabled,
    scheduleMode,
  };

  if (scheduleMode === 'interval') {
    const intervalSec = parseInt(formData.get('intervalSec') as string, 10);
    heartbeat.intervalSec = Number.isFinite(intervalSec) ? intervalSec : 300;
  } else {
    heartbeat.cronExpression = ((formData.get('cronExpression') as string) ?? '').trim();
    heartbeat.timezone = ((formData.get('timezone') as string) || 'UTC').trim() || 'UTC';
    heartbeat.intervalSec = 0;
  }

  const maxStepsRaw = formData.get('maxSteps') as string;
  const maxSteps = maxStepsRaw ? parseInt(maxStepsRaw, 10) : 30;
  if (Number.isFinite(maxSteps) && maxSteps >= 1) {
    heartbeat.maxSteps = maxSteps;
  }

  const timeoutSecRaw = formData.get('timeoutSec') as string;
  const heartbeatSec = parseHeartbeatTimeoutSec(timeoutSecRaw, 300);

  const timeout: Partial<AgentRuntimeConfig['timeout']> = {
    heartbeatSec,
  };

  const timeoutError = validateTimeoutConfig(timeout);
  if (timeoutError) {
    return actionError(timeoutError);
  }

  try {
    await updateAgentRuntimeConfig(agentId, { heartbeat, timeout });
  } catch (err) {
    return actionError(
      err instanceof AgentValidationError ? err.message : 'Failed to update heartbeat settings.',
    );
  }

  return actionSuccess(
    'Heartbeat settings saved. Ensure pnpm workers:dev is running for automatic heartbeats.',
  );
}

async function updateCapabilities(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  'use server';
  await requireBoardSession();

  const agentId = formData.get('agentId') as string;
  const urlKey = formData.get('urlKey') as string;

  const { GRANULAR_TOOL_GROUPS } = await import('@tourbillon/shared/tool-catalog');
  const { TOOLSET_CATALOG, SKILL_CATALOG, CONTROL_PLANE_SKILL_SLUG } = await import(
    '@tourbillon/shared/constants'
  );
  const { discoverCompanySkillSlugs } = await import('@tourbillon/shared/company-workspace');

  const allToolIds = GRANULAR_TOOL_GROUPS.flatMap((g) => g.tools.map((t) => t.id));
  const assignedTools = allToolIds.filter((id) => formData.get(`tool_${id}`) === 'on');

  const toolsets = TOOLSET_CATALOG.filter(
    (entry) => entry.id !== 'code-execution' && formData.get(`toolset_${entry.id}`) === 'on',
  ).map((entry) => entry.id);

  const existingAgent = await db.query.agents.findFirst({ where: eq(agents.id, agentId) });
  if (existingAgent?.assignedToolsets.includes('code-execution')) {
    toolsets.push('code-execution');
  }

  const companySkillSlugs = existingAgent
    ? await discoverCompanySkillSlugs(existingAgent.companyId)
    : [];
  const skillChoices = [
    ...SKILL_CATALOG.map((entry) => entry.id),
    ...companySkillSlugs.filter((slug) => !SKILL_CATALOG.some((entry) => entry.id === slug)),
  ];
  const assignedSkills = [
    CONTROL_PLANE_SKILL_SLUG,
    ...skillChoices.filter(
      (slug) =>
        slug !== CONTROL_PLANE_SKILL_SLUG && formData.get(`skill_${slug}`) === 'on',
    ),
  ];

  const integrationKeys = formData.getAll('integrationKey').map(String);
  const integrationValues = formData.getAll('integrationValue').map(String);
  const integrations: Record<string, string> = {};
  for (let i = 0; i < integrationKeys.length; i++) {
    const key = integrationKeys[i]?.trim();
    const value = integrationValues[i]?.trim();
    if (!key || !value) continue;
    integrations[key] = value;
  }
  const clearIntegrations = formData.getAll('clearIntegration').map(String);

  const mcpToolPolicy: Record<string, { allow: string[] }> = {};
  for (const serverId of formData.getAll('mcpServerPolicy').map(String)) {
    if (!serverId.trim()) continue;
    mcpToolPolicy[serverId] = {
      allow: formData.getAll(`mcpAllow_${serverId}`).map(String).filter(Boolean),
    };
  }

  const mcpServerIds = formData
    .getAll('mcpServerId')
    .map(String)
    .map((id) => id.trim())
    .filter(Boolean);

  const knowledgeGraph = {
    private: formData.get('kgMountPrivate') === 'on',
    company: formData.get('kgMountCompany') === 'on',
  };

  const browser = { screenshots: formData.get('browserScreenshots') === 'on' };

  try {
    await updateAgentCapabilities(agentId, {
      toolsets,
      assignedTools,
      assignedSkills,
      integrations,
      clearIntegrations,
      mcpServerIds,
      mcpToolPolicy,
      knowledgeGraph,
      browser,
    });
  } catch (err) {
    return actionError(
      err instanceof AgentValidationError ? err.message : 'Failed to update capabilities.',
    );
  }

  if (urlKey) {
    revalidatePath(`/agent/${urlKey}`);
  }

  return actionSuccess("Capabilities saved. Changes apply on the agent's next heartbeat.");
}

async function updateCodeExecution(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  'use server';
  await requireBoardSession();

  let parsed;
  try {
    parsed = parseCodeExecutionFormData(formData);
  } catch (err) {
    return actionError(err instanceof Error ? err.message : 'Invalid egress allow-list.');
  }

  if (parsed.timeoutRaw && (!Number.isFinite(parsed.timeoutMs) || parsed.timeoutMs! < 1000)) {
    return actionError('Timeout must be at least 1000 ms.');
  }

  try {
    await updateAgentCodeExecution(parsed.agentId, parsed.input);
  } catch (err) {
    return actionError(
      err instanceof AgentValidationError
        ? err.message
        : 'Failed to update code execution settings.',
    );
  }

  return actionSuccess(
    "Code & execution settings saved. Changes apply on the agent's next heartbeat.",
  );
}

async function updateBudgetConfig(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  'use server';
  await requireBoardSession();

  const agentId = formData.get('agentId') as string;
  const enforce = formData.get('enforceBudget') === 'on';
  const budgetMonthlyTokens = parseInt(formData.get('budgetMonthlyTokens') as string, 10);

  if (!Number.isInteger(budgetMonthlyTokens) || budgetMonthlyTokens < 0) {
    return actionError('Monthly token budget must be a non-negative integer.');
  }

  try {
    await updateAgentBudget(agentId, { budgetMonthlyTokens, enforce });
  } catch (err) {
    return actionError(
      err instanceof AgentValidationError ? err.message : 'Failed to update budget settings.',
    );
  }

  return actionSuccess('Budget settings saved.');
}

async function updateMailConfig(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  'use server';
  await requireBoardSession();

  const agentId = formData.get('agentId') as string;
  const mailEnabled = formData.get('mailEnabled') === 'on';

  try {
    await updateAgentRuntimeConfig(agentId, {
      mail: { enabled: mailEnabled },
    });
  } catch (err) {
    return actionError(
      err instanceof AgentValidationError ? err.message : 'Failed to update DM settings.',
    );
  }

  return actionSuccess(
    "DM settings saved. Changes apply on the agent's next heartbeat or chat session.",
  );
}

async function updateAgentOmConfig(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  'use server';
  await requireBoardSession();

  const agentId = formData.get('agentId') as string;
  const mode = (formData.get('mode') as 'inherit' | 'off' | 'on') || 'inherit';

  const providerId = (formData.get('providerId') as string) || undefined;
  const modelId = (formData.get('modelId') as string) || undefined;
  
  const maxOutputTokensRaw = formData.get('maxOutputTokens') as string;
  const maxOutputTokens = maxOutputTokensRaw ? parseInt(maxOutputTokensRaw, 10) : undefined;
  
  const observeAfterTokensRaw = formData.get('observeAfterTokens') as string;
  const observeAfterTokens = observeAfterTokensRaw ? parseInt(observeAfterTokensRaw, 10) : undefined;
  
  const reflectAfterTokensRaw = formData.get('reflectAfterTokens') as string;
  const reflectAfterTokens = reflectAfterTokensRaw ? parseInt(reflectAfterTokensRaw, 10) : undefined;
  
  const temperatureRaw = formData.get('temperature') as string;
  const temperature = temperatureRaw ? parseFloat(temperatureRaw) : undefined;

  try {
    const { updateAgentObservationalMemory } = await import('@/lib/agents');
    await updateAgentObservationalMemory(agentId, {
      mode,
      providerId,
      modelId,
      maxOutputTokens,
      observeAfterTokens,
      reflectAfterTokens,
      temperature,
    });
  } catch (err) {
    return actionError(
      err instanceof Error ? err.message : 'Failed to update Observational Memory.',
    );
  }

  return actionSuccess(
    "Observational Memory saved. Changes apply on the agent's next heartbeat or chat session.",
  );
}

/** #281 — Connection tab save for external harness agents. */
async function updateHarnessConnection(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  'use server';
  await requireBoardSession();

  const agentId = formData.get('agentId') as string;
  const kind = formData.get('harnessKind') as string;
  const mode = formData.get('harnessMode') as string;
  if (kind !== 'hermes' && kind !== 'opencode') {
    return actionError('Harness must be Hermes or OpenCode.');
  }
  if (mode !== 'local' && mode !== 'remote') {
    return actionError('Mode must be local or remote.');
  }

  try {
    await updateAgentHarnessConnection(agentId, {
      kind,
      mode,
      command: (formData.get('harnessCommand') as string) || undefined,
      localBaseUrl: (formData.get('harnessLocalBaseUrl') as string) || undefined,
      harnessBaseUrl: (formData.get('harnessBaseUrl') as string) || undefined,
      apiToken: (formData.get('harnessApiToken') as string) || undefined,
      callbackBaseUrl: (formData.get('harnessCallbackBaseUrl') as string) || undefined,
    });
  } catch (err) {
    return actionError(err instanceof Error ? err.message : 'Failed to save connection.');
  }

  return actionSuccess('Connection saved. Changes apply on the agent’s next wake.');
}

async function updateProfile(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  'use server';
  await requireBoardSession();

  const agentId = formData.get('agentId') as string;
  const currentUrlKey = formData.get('currentUrlKey') as string;
  const reportsToRaw = formData.get('reportsToId') as string;

  let updated;
  try {
    updated = await updateAgentProfile(agentId, {
      name: formData.get('name') as string,
      title: formData.get('title') as string,
      urlKey: formData.get('urlKey') as string,
      reportsToId: reportsToRaw || null,
    });
  } catch (err) {
    return actionError(
      err instanceof AgentValidationError ? err.message : 'Failed to update agent profile.',
    );
  }

  if (updated.urlKey !== currentUrlKey) {
    return actionSuccess('Agent profile saved.', `/agent/${updated.urlKey}`);
  }
  return actionSuccess('Agent profile saved.');
}

async function updateModel(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  'use server';
  await requireBoardSession();

  const agentId = formData.get('agentId') as string;
  const modelId = formData.get('modelId') as string;
  const providerId = formData.get('providerId') as string | null;

  try {
    await updateAgentModel(agentId, { modelId, providerId });
  } catch (err) {
    return actionError(
      err instanceof AgentValidationError ? err.message : 'Failed to update model.',
    );
  }

  return actionSuccess("Model saved. Changes apply on the agent's next heartbeat.");
}

async function updateModelSettings(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  'use server';
  await requireBoardSession();

  const agentId = formData.get('agentId') as string;

  try {
    const patch = modelSettingsFromFormData(formData);
    await updateAgentModelSettings(agentId, patch);
  } catch (err) {
    return actionError(
      err instanceof AgentValidationError
        ? err.message
        : 'Failed to update generation settings.',
    );
  }

  return actionSuccess("Generation settings saved. Changes apply on the agent's next heartbeat.");
}

async function updateInstructions(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  'use server';
  await requireBoardSession();

  const agentId = formData.get('agentId') as string;

  try {
    await updateAgentInstructions(agentId, {
      soulMd: formData.get('instructionsBundleSoulMd') as string,
      agentsMd: formData.get('instructionsBundleAgentsMd') as string,
    });
  } catch (err) {
    return actionError(
      err instanceof AgentValidationError ? err.message : 'Failed to update instructions.',
    );
  }

  return actionSuccess("Instructions saved. Changes apply on the agent's next heartbeat.");
}

async function toggleRoutine(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  'use server';
  await requireBoardSession();

  const routineId = formData.get('routineId') as string;
  const agentId = formData.get('agentId') as string;
  const enabled = formData.get('enabled') === 'true';

  try {
    await setRoutineEnabled(routineId, agentId, enabled);
  } catch (err) {
    return actionError(err instanceof Error ? err.message : 'Failed to update routine.');
  }

  return actionSuccess(enabled ? 'Routine enabled.' : 'Routine disabled.');
}

async function cloneAgentAction(
  _prev: ActionResult | null,
  formData: FormData,
): Promise<ActionResult> {
  'use server';
  await requireBoardSession();

  const sourceAgentId = formData.get('sourceAgentId') as string;
  const name = formData.get('name') as string;
  const urlKey = formData.get('urlKey') as string;
  const copyCredentials = formData.get('copyCredentials') === 'on';

  try {
    const created = await cloneAgent({
      sourceAgentId,
      name,
      urlKey,
      copyCredentials,
    });
    return actionSuccess(`Cloned as ${created.name}.`, `/agent/${created.urlKey}`);
  } catch (err) {
    return actionError(
      err instanceof AgentValidationError ? err.message : 'Failed to clone agent.',
    );
  }
}

export default async function AgentDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ urlKey: string }>;
  searchParams: Promise<{ saved?: string; error?: string; c?: string; killed?: string }>;
}) {
  const { urlKey } = await params;
  const resolvedSearchParams = await searchParams;
  const { saved, error: errorParam, killed } = resolvedSearchParams;
  const companyIdParam = parseCompanyIdFromSearchParams(resolvedSearchParams);

  let agent = companyIdParam
    ? await getAgentByUrlKey(urlKey, companyIdParam)
    : await getAgentByUrlKey(urlKey);

  if (!agent) {
    const matches = await listAgentsByUrlKey(urlKey);
    if (matches.length === 0) notFound();
    if (matches.length > 1 && !companyIdParam) {
      return <AgentDisambiguation urlKey={urlKey} matches={matches} />;
    }
    agent = matches[0]!.agent;
  }

  const company = await getCompanyById(agent.companyId);

  const [
    directReports,
    companyAgents,
    recentRuns,
    inFlightHeartbeat,
    agentRoutines,
    goals,
    projects,
    providerList,
    providerRecord,
    suggestedCloneUrlKey,
    providerOnForCompany,
  ] = await Promise.all([
    db.select().from(agents).where(eq(agents.reportsToId, agent.id)),
    db
      .select({ id: agents.id, name: agents.name, urlKey: agents.urlKey, title: agents.title })
      .from(agents)
      .where(eq(agents.companyId, agent.companyId))
      .orderBy(agents.name),
    db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.agentId, agent.id))
      .orderBy(desc(heartbeatRuns.startedAt))
      .limit(5),
    getInFlightHeartbeatRun(agent.id),
    listRoutinesForAgent(agent.id),
    listGoalOptions(false, agent.companyId),
    listProjectOptions(undefined, agent.companyId),
    // PRV-1: pickers offer providers switched on for this company (current choices stay listed).
    listLlmProvidersForCompanyPicker(agent.companyId, [
      agent.providerId,
      (agent.runtimeConfig as AgentRuntimeConfig | null)?.observationalMemory?.providerId,
    ]),
    agent.providerId ? getLlmProviderRecordById(agent.providerId) : Promise.resolve(null),
    suggestCloneUrlKey(agent.companyId, agent.urlKey),
    agent.providerId
      ? isLlmProviderOnForCompany(agent.companyId, agent.providerId)
      : Promise.resolve(true),
  ]);

  const runtime = agent.runtimeConfig as AgentRuntimeConfig;
  const existingSecretKeys = Object.keys(runtime.secrets ?? {});
  const budgetEnforced = isAgentBudgetEnforced(runtime);
  const budgetUsedPct = agent.budgetMonthlyTokens
    ? Math.round((agent.spentMonthlyTokens / agent.budgetMonthlyTokens) * 100)
    : 0;

  const canRunHeartbeat =
    agent.status === 'active' &&
    !isAgentBudgetExceeded(agent.spentMonthlyTokens, agent.budgetMonthlyTokens, runtime);
  const error = errorParam ? decodeURIComponent(errorParam) : null;
  const providerConfig = resolveModelProviderConfig(
    modelProviderOverridesFromAgent(agent.adapterType, agent.adapterConfig),
    agent.modelId,
    providerRecord,
  );
  const enabledTools = resolveAssignedTools({
    role: agent.role,
    assignedToolsets: agent.assignedToolsets,
    runtimeConfig: runtime,
  });

  const codeExecutionAvailability = await isCodeExecutionAvailable(runtime);
  const sandboxPathPreview = formatExecutionWorkspacePathPreview(agent.companyId);
  const codeExecutionEnabled = agent.assignedToolsets.includes('code-execution');
  const agentRuntimeType = agentRuntimeFromAdapter(agent.adapterType);
  // #281 — external harness agents hide the native-only config surfaces and get
  // a Connection tab in their place.
  const externalKind = externalHarnessKindFromAgentFields(agent.adapterType, agent.adapterConfig);
  const externalBind = (agent.adapterConfig ?? {}) as Record<string, unknown>;
  const connectionSummary = externalKind
    ? {
        mode: typeof externalBind.mode === 'string' ? externalBind.mode : 'local',
        command: typeof externalBind.command === 'string' ? externalBind.command : undefined,
        localBaseUrl: typeof externalBind.localBaseUrl === 'string' ? externalBind.localBaseUrl : undefined,
        harnessBaseUrl: typeof externalBind.harnessBaseUrl === 'string' ? externalBind.harnessBaseUrl : undefined,
        callbackBaseUrl: typeof externalBind.callbackBaseUrl === 'string' ? externalBind.callbackBaseUrl : undefined,
        hasApiToken: typeof externalBind.apiToken === 'string' && externalBind.apiToken.length > 0,
      }
    : null;
  const { discoverCompanySkillSlugs } = await import('@tourbillon/shared/company-workspace');
  const { listToggleableMcpServerDefinitions } = await import('@tourbillon/shared/mcp-registry');
  const companySkillSlugs = await discoverCompanySkillSlugs(agent.companyId);
  const toggleableMcpServers = listToggleableMcpServerDefinitions(
    company?.allowedMcpServerIds ?? [],
  ).map((server) => ({
    id: server.id,
    label: server.label,
    source: server.source ?? 'builtin',
  }));

  // Observational Memory settings
  const companySettings = parseCompanySettings(company?.settings);
  const companyOm = companySettings.observationalMemory ?? null;
  const agentOm = runtime.observationalMemory;
  const agentOmMode = (agentOm?.mode ?? 'inherit') as 'inherit' | 'off' | 'on';
  // AGENT-AVATAR-UI: chosen shape + colour (null = today's default circle).
  const avatarConfig = agentAvatarFromRuntimeConfig(agent.runtimeConfig);

  return (
    <>
      <ChatPageContext
        contextType="agent"
        contextId={agent.id}
        contextTitle={agent.name}
        defaultAgentId={agent.id}
        defaultAgentName={agent.name}
      />
      <div className="p-6 space-y-6 max-w-5xl">
        {company ? (
          <DeepLinkCompanySync requiredCompanyId={company.id} requiredCompanyName={company.name} />
        ) : null}
      <div>
        <Link href="/agent" className="text-sm text-muted-foreground hover:text-foreground">
          ← Back to agents
        </Link>
        <div className="flex items-start justify-between mt-2 gap-4">
          <div className="flex items-center gap-4">
            {avatarConfig ? (
              <AgentAvatar name={agent.name} config={avatarConfig} size="header" />
            ) : (
              <div className="w-12 h-12 rounded-full bg-primary/10 flex items-center justify-center text-primary font-bold text-lg">
                {agent.name.charAt(0)}
              </div>
            )}
            <div>
              <h1 className="text-2xl font-bold tracking-tight">{agent.name}</h1>
              <p className="text-muted-foreground">{agent.title}</p>
              <p className="text-xs font-mono text-muted-foreground mt-1">/agent/{agent.urlKey}</p>
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <OpenInChatButton
              agentUrlKey={agent.urlKey}
              agentName={agent.name}
              contextType="agent"
              contextId={agent.id}
              contextTitle={agent.name}
            />
            {canToggleAgentChip(agent.status) ? (
              <AgentActiveChip
                agentId={agent.id}
                urlKey={agent.urlKey}
                initialStatus={agent.status}
                inFlightHeartbeat={inFlightHeartbeat}
              />
            ) : (
              <AgentStatusBadge status={agent.status} />
            )}
            <AgentHeartbeatHeaderActions
              agentId={agent.id}
              companyId={agent.companyId}
              urlKey={agent.urlKey}
              agentName={agent.name}
              canRunHeartbeat={canRunHeartbeat}
              initialInFlight={inFlightHeartbeat}
            />
          </div>
        </div>
      </div>

      <AgentQueryToast saved={saved} error={error} killed={killed} urlKey={agent.urlKey} />

      <AgentDetailTabs
        overview={
          <AgentOverviewConfigTabs
            profile={
              <>
                <section className="border rounded-lg p-4 space-y-4">
                  <div>
                    <h2 className="text-sm font-semibold">Profile</h2>
                    <p className="text-xs text-muted-foreground mt-1">Name, title, URL slug, and reporting line.</p>
                  </div>
                  <ActionForm action={updateProfile} className="space-y-4">
                    <input type="hidden" name="agentId" value={agent.id} />
                    <input type="hidden" name="currentUrlKey" value={agent.urlKey} />
                    <div className="grid gap-4 sm:grid-cols-2">
                      <div className="space-y-1.5">
                        <label htmlFor="agent-name" className="text-sm font-medium">
                          Name
                        </label>
                        <input
                          id="agent-name"
                          name="name"
                          type="text"
                          required
                          defaultValue={agent.name}
                          className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                        />
                      </div>
                      <div className="space-y-1.5">
                        <label htmlFor="agent-title" className="text-sm font-medium">
                          Title
                        </label>
                        <input
                          id="agent-title"
                          name="title"
                          type="text"
                          required
                          defaultValue={agent.title}
                          className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                        />
                      </div>
                      <div className="space-y-1.5">
                        <label htmlFor="agent-url-key" className="text-sm font-medium">
                          Agent ID
                        </label>
                        <input
                          id="agent-url-key"
                          name="urlKey"
                          type="text"
                          required
                          defaultValue={agent.urlKey}
                          className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm font-mono"
                        />
                        <p className="text-xs text-muted-foreground">
                          URL slug — <span className="font-mono">/agent/{agent.urlKey}</span>. Changing this
                          only updates the link; issues, heartbeats, and other records stay tied to the same
                          internal agent.
                        </p>
                      </div>
                    </div>
                    <div className="space-y-1.5 max-w-md">
                      <label htmlFor="agent-reports-to" className="text-sm font-medium">
                        Reports to
                      </label>
                      <select
                        id="agent-reports-to"
                        name="reportsToId"
                        defaultValue={agent.reportsToId ?? ''}
                        className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                      >
                        <option value="">None</option>
                        {companyAgents
                          .filter((a) => a.id !== agent.id)
                          .map((a) => (
                            <option key={a.id} value={a.id}>
                              {a.name} ({a.title})
                            </option>
                          ))}
                      </select>
                    </div>
                    <ActionSubmitButton label="Save profile" />
                  </ActionForm>
                  {directReports.length > 0 && (
                    <div className="border-t pt-4 text-sm">
                      <p className="text-muted-foreground mb-2">Direct reports</p>
                      <ul className="space-y-1">
                        {directReports.map((report) => (
                          <li key={report.id}>
                            <Link href={`/agent/${report.urlKey}`} className="font-medium hover:underline">
                              {report.name}
                            </Link>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </section>

                <AgentAvatarSection
                  agentId={agent.id}
                  urlKey={agent.urlKey}
                  agentName={agent.name}
                  initial={avatarConfig}
                  updateAvatar={updateAvatarConfig}
                />

                <section className="border rounded-lg p-4 space-y-4">
                  <div>
                    <h2 className="text-sm font-semibold">Role</h2>
                    <p className="text-xs text-muted-foreground mt-1">
                      Changing role resets skills, toolsets, and assigned tools to that role&apos;s defaults.
                    </p>
                  </div>
                  <ActionForm action={updateAgentRoleAction} className="space-y-4">
                    <input type="hidden" name="agentId" value={agent.id} />
                    <div className="space-y-1.5">
                      <label htmlFor="agent-role" className="text-sm font-medium">
                        Role
                      </label>
                      <select
                        id="agent-role"
                        name="role"
                        required
                        defaultValue={agent.role}
                        className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm"
                      >
                        {AGENT_ROLE_OPTIONS.map((role) => (
                          <option key={role.value} value={role.value}>
                            {role.label}
                          </option>
                        ))}
                      </select>
                    </div>
                    <ActionSubmitButton label="Save role" />
                  </ActionForm>
                </section>

                {externalKind && (
                  <section className="border rounded-lg p-4 space-y-4">
                    <div>
                      <h2 className="text-sm font-semibold">Agent type</h2>
                      <p className="text-xs text-muted-foreground mt-1">
                        This agent runs outside Tourbillon. The harness owns its model, prompt, and
                        tools; Tourbillon wakes it and gates the board tools it calls back into.
                      </p>
                    </div>
                    <div className="grid grid-cols-2 gap-4 text-sm">
                      <DetailCard label="Agent type" value={externalHarnessLabel(externalKind)} />
                    </div>
                  </section>
                )}

                {!externalKind && (
                <section className="border rounded-lg p-4 space-y-4">
                  <div>
                    <h2 className="text-sm font-semibold">Instructions</h2>
                    <p className="text-xs text-muted-foreground mt-1">
                      Injected into the system prompt on every heartbeat — SOUL first, then AGENTS, then assigned skills.
                    </p>
                    {agent.assignedToolsets.includes('knowledge-graph') && (
                      <p className="text-xs text-muted-foreground mt-2 rounded-md border border-dashed p-2">
                        Knowledge graph tip for SOUL/AGENTS: name which mounts this agent has (private / company), prefer
                        company for shared durable facts, private for hypotheses and sensitive notes, and always search the
                        target scope before writing. Full protocol is in the knowledge-graph skill.
                      </p>
                    )}
                  </div>
                  <ActionForm action={updateInstructions} className="space-y-4">
                    <input type="hidden" name="agentId" value={agent.id} />
                    <div className="space-y-1.5">
                      <label htmlFor="instructionsBundleSoulMd" className="text-sm font-medium">
                        SOUL.md
                      </label>
                      <p className="text-xs text-muted-foreground">Personality, values, and communication style.</p>
                      <textarea
                        id="instructionsBundleSoulMd"
                        name="instructionsBundleSoulMd"
                        rows={12}
                        defaultValue={agent.instructionsBundleSoulMd ?? ''}
                        className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm font-mono"
                      />
                    </div>
                    <div className="space-y-1.5">
                      <label htmlFor="instructionsBundleAgentsMd" className="text-sm font-medium">
                        AGENTS.md
                      </label>
                      <p className="text-xs text-muted-foreground">Role responsibilities, domain context, and constraints.</p>
                      <textarea
                        id="instructionsBundleAgentsMd"
                        name="instructionsBundleAgentsMd"
                        rows={12}
                        defaultValue={agent.instructionsBundleAgentsMd ?? ''}
                        className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm font-mono"
                      />
                    </div>
                    <ActionSubmitButton label="Save instructions" />
                  </ActionForm>
                </section>
                )}
              </>
            }
            connection={
              externalKind && connectionSummary ? (
                <section className="border rounded-lg p-4 space-y-4">
                  <div>
                    <h2 className="text-sm font-semibold">Connection</h2>
                    <p className="text-xs text-muted-foreground mt-1">
                      Wake target and callback surface for the external harness. A saved token is
                      never shown again — leave the field blank to keep it.
                    </p>
                  </div>
                  <AgentConnectionForm
                    agentId={agent.id}
                    kind={externalKind}
                    summary={connectionSummary}
                    updateConnection={updateHarnessConnection}
                  />
                </section>
              ) : null
            }
            model={
              externalKind ? null : (
              <>
                <section className="border rounded-lg p-4 space-y-4">
                  <div>
                    <h2 className="text-sm font-semibold">Model</h2>
                    <p className="text-xs text-muted-foreground mt-1">
                      LLM used on heartbeats. Select a registered provider and model identifier.
                    </p>
                  </div>
                  <div className="grid grid-cols-2 gap-4 text-sm">
                    <DetailCard label="Agent type" value={agentRuntimeLabel(agent.adapterType)} />
                    <DetailCard
                      label="Provider"
                      value={providerConfig.providerName ?? providerConfig.provider}
                    />
                    <DetailCard label="API mode" value={providerConfig.apiMode} />
                    <DetailCard label="Endpoint" value={redactBaseURL(providerConfig.baseURL)} />
                  </div>
                  {!providerOnForCompany ? (
                    <p
                      role="status"
                      className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-700 dark:bg-amber-950 dark:text-amber-100"
                    >
                      {providerRecord?.name ?? 'This provider'} is switched off for this company. Runs use the
                      company default provider until you pick another provider here or switch it back on in
                      Settings → Providers.
                    </p>
                  ) : null}
                  <AgentModelForm
                    agentId={agent.id}
                    urlKey={agent.urlKey}
                    initialModelId={agent.modelId ?? providerConfig.defaultModel}
                    initialProviderId={agent.providerId}
                    providers={providerList.map((p) => ({
                      id: p.id,
                      name: p.name,
                      type: p.type,
                      baseURL: p.baseURL,
                      isDefault: p.isDefault,
                    }))}
                    updateModel={updateModel}
                  />
                  <AgentModelSettingsForm
                    agentId={agent.id}
                    urlKey={agent.urlKey}
                    initialSettings={runtime.model}
                    providerDefaults={providerRecord?.defaultModelSettings}
                    updateModelSettings={updateModelSettings}
                  />
                </section>
              </>
              )
            }
            runtime={
              externalKind ? null : (
              <section className="border rounded-lg p-4 space-y-4">
                <div>
                  <h2 className="text-sm font-semibold">Code &amp; execution</h2>
                  <p className="text-xs text-muted-foreground mt-1">
                    Runtime type and isolated sandbox for writing and running code. Orthogonal to other toolsets
                    below.
                  </p>
                </div>
                <AgentCodeExecutionForm
                  agentId={agent.id}
                  urlKey={agent.urlKey}
                  runtimeType={agentRuntimeType}
                  codeExecutionEnabled={codeExecutionEnabled}
                  availability={codeExecutionAvailability}
                  sandboxPathPreview={sandboxPathPreview}
                  timeoutOverride={runtime.codeExecution?.timeoutMs}
                  isolationOverride={runtime.codeExecution?.isolation}
                  allowNetworkOverride={runtime.codeExecution?.allowNetwork}
                  egressAllowListOverride={runtime.codeExecution?.egressAllowList}
                  updateCodeExecution={updateCodeExecution}
                />
              </section>
              )
            }
            heartbeats={
              <>
                <section className="border rounded-lg p-4 space-y-4">
                  <h2 className="text-sm font-semibold">Automatic heartbeats</h2>
                  <AgentHeartbeatForm
                    agentId={agent.id}
                    urlKey={agent.urlKey}
                    heartbeat={runtime.heartbeat}
                    timeout={runtime.timeout}
                    updateHeartbeatConfig={updateHeartbeatConfig}
                  />
                  <dl className="grid grid-cols-2 gap-3 text-sm border-t pt-3">
                    <div>
                      <dt className="text-muted-foreground">Timeout</dt>
                      <dd className="font-medium mt-0.5">{runtime.timeout?.heartbeatSec ?? 300}s</dd>
                    </div>
                    <div>
                      <dt className="text-muted-foreground">Max steps</dt>
                      <dd className="font-medium mt-0.5">{runtime.heartbeat?.maxSteps ?? 30}</dd>
                    </div>
                  </dl>
                </section>
              </>
            }
            capabilities={
              externalKind ? null : (
              <>
                <section className="border rounded-lg p-4 space-y-4">
                  <h2 className="text-sm font-semibold">Capabilities</h2>
                  <AgentCapabilitiesForm
                    agentId={agent.id}
                    urlKey={agent.urlKey}
                    assignedSkills={agent.assignedSkills}
                    companySkillSlugs={companySkillSlugs}
                    assignedToolsets={agent.assignedToolsets}
                    assignedMcpServerIds={agent.mcpServerIds}
                    toggleableMcpServers={toggleableMcpServers}
                    enabledTools={enabledTools}
                    mcpToolPolicy={runtime.mcpToolPolicy}
                    knowledgeGraph={runtime.knowledgeGraph}
                    browserConfig={runtime.browser}
                    integrationOverrides={{
                      ...(runtime.tavilyApiKey ? { tavilyApiKey: runtime.tavilyApiKey } : {}),
                      ...(runtime.mcpCredentials?.['buffer-mcp']
                        ? { bufferApiKey: runtime.mcpCredentials['buffer-mcp'] }
                        : {}),
                      ...(runtime.searxngUrl ? { searxngUrl: runtime.searxngUrl } : {}),
                      ...(runtime.searxngApiKey ? { searxngApiKey: runtime.searxngApiKey } : {}),
                    }}
                    updateCapabilities={updateCapabilities}
                  />
                </section>

                <section className="border rounded-lg p-4 space-y-4">
                  <div>
                    <h2 className="text-sm font-semibold">Direct messages to other agents</h2>
                    <p className="text-xs text-muted-foreground mt-1">
                      When enabled, this agent can send and receive DMs via <code className="text-xs">sendToAgent</code>.
                      The agent-dm skill is auto-loaded when DMs are enabled.
                    </p>
                  </div>
                  <ActionForm action={updateMailConfig} className="space-y-4 text-sm">
                    <input type="hidden" name="agentId" value={agent.id} />
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        name="mailEnabled"
                        defaultChecked={runtime.mail?.enabled ?? true}
                        className="rounded border-input"
                      />
                      <span>Allow DMs</span>
                    </label>
                    <p className="text-xs text-muted-foreground -mt-2 pl-6">
                      When disabled, <code className="text-xs">sendToAgent</code> is removed from this agent&apos;s toolset.
                    </p>
                    <ActionSubmitButton label="Save DM settings" />
                  </ActionForm>
                </section>
              </>
              )
            }
            secrets={
              <>
                <section className="border rounded-lg p-4 space-y-4">
                  <AgentSecretsForm
                    agentId={agent.id}
                    urlKey={agent.urlKey}
                    existingKeys={existingSecretKeys}
                  />
                </section>
              </>
            }
            budget={
              externalKind ? null : (
              <section className="border rounded-lg p-4 space-y-4">
                <h2 className="text-sm font-semibold">Budget</h2>
                <div className="text-sm">
                  <p className="font-medium">
                    {agent.spentMonthlyTokens.toLocaleString()} / {agent.budgetMonthlyTokens.toLocaleString()} tokens
                  </p>
                  <div className="mt-2 h-2 rounded-full bg-muted overflow-hidden">
                    <div
                      className={`h-full rounded-full ${budgetEnforced && budgetUsedPct >= 100 ? 'bg-destructive' : 'bg-primary'}`}
                      style={{ width: `${Math.min(budgetUsedPct, 100)}%` }}
                    />
                  </div>
                  <p className="text-muted-foreground mt-1">
                    {budgetUsedPct}% used this month
                    {!budgetEnforced && ' · enforcement off'}
                  </p>
                </div>

                <ActionForm action={updateBudgetConfig} className="space-y-4 border-t pt-4 text-sm">
                  <input type="hidden" name="agentId" value={agent.id} />
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      name="enforceBudget"
                      defaultChecked={budgetEnforced}
                      className="rounded border-input"
                    />
                    <span>Enforce monthly token budget</span>
                  </label>
                  <p className="text-xs text-muted-foreground -mt-2 pl-6">
                    When off, heartbeats run even if the agent is over its allocation. Usage is still tracked.
                  </p>

                  <div>
                    <label htmlFor="budgetMonthlyTokens" className="text-muted-foreground block mb-1">
                      Monthly token allocation
                    </label>
                    <input
                      id="budgetMonthlyTokens"
                      name="budgetMonthlyTokens"
                      type="number"
                      min={0}
                      step={1}
                      required
                      defaultValue={agent.budgetMonthlyTokens}
                      className="w-full max-w-xs rounded-md border border-input bg-background px-3 py-1.5 text-sm"
                    />
                  </div>

                  <ActionSubmitButton label="Save budget settings" />
                </ActionForm>
              </section>
              )
            }
            routines={
              agentRoutines.length > 0 ? (
                <section className="border rounded-lg divide-y">
                  <div className="p-4">
                    <h2 className="text-sm font-semibold">Routines</h2>
                    <p className="text-xs text-muted-foreground mt-1">Cron-based wakes that create issues then trigger heartbeats.</p>
                  </div>
                  {agentRoutines.map((routine) => (
                    <div key={routine.id} className="flex items-center justify-between gap-4 p-4 text-sm">
                      <div>
                        <p className="font-medium">{routine.name}</p>
                        <p className="text-xs font-mono text-muted-foreground mt-0.5">{routine.cronExpression}</p>
                        <p className="text-xs text-muted-foreground">{routine.timezone}</p>
                      </div>
                      <AgentRoutineToggle
                        routineId={routine.id}
                        agentId={agent.id}
                        urlKey={agent.urlKey}
                        initiallyEnabled={routine.enabled}
                        toggleRoutine={toggleRoutine}
                      />
                    </div>
                  ))}
                </section>
              ) : null
            }
            danger={
              <section className="border border-destructive/30 rounded-lg p-4 space-y-4">
                <div>
                  <h2 className="text-sm font-semibold text-destructive">Danger zone</h2>
                  <p className="text-xs text-muted-foreground mt-1">
                    Permanently deletes this agent and cascades heartbeat, cost, and routine history.
                    Assigned issues, goals, and projects become unassigned.
                  </p>
                </div>
                {directReports.length > 0 ? (
                  <div className="rounded-md border border-destructive/50 bg-destructive/10 px-4 py-3 text-sm text-destructive">
                    Cannot delete while this agent has direct reports:{' '}
                    {directReports.map((report, i) => (
                      <span key={report.id}>
                        {i > 0 ? ', ' : ''}
                        <Link href={`/agent/${report.urlKey}`} className="font-medium underline">
                          {report.name}
                        </Link>
                      </span>
                    ))}
                    . Reassign them first.
                  </div>
                ) : (
                  <form action={deleteAgentAction} className="space-y-4 max-w-md">
                    <input type="hidden" name="agentId" value={agent.id} />
                    <input type="hidden" name="urlKey" value={agent.urlKey} />
                    <div className="space-y-1.5">
                      <label htmlFor="confirm-url-key" className="text-sm font-medium">
                        Type <span className="font-mono">{agent.urlKey}</span> to confirm
                      </label>
                      <input
                        id="confirm-url-key"
                        name="confirmUrlKey"
                        type="text"
                        required
                        autoComplete="off"
                        placeholder={agent.urlKey}
                        className="w-full rounded-md border border-input bg-background px-3 py-2 text-sm font-mono"
                      />
                    </div>
                    <button
                      type="submit"
                      className="inline-flex items-center justify-center rounded-md border border-destructive px-3 py-1.5 text-sm font-medium text-destructive hover:bg-destructive/10"
                    >
                      Delete agent
                    </button>
                  </form>
                )}
              </section>
            }
            recentHeartbeats={
              <section className="border rounded-lg divide-y">
                <div className="flex items-center justify-between p-4">
                  <h2 className="text-sm font-semibold">Recent heartbeats</h2>
                  {recentRuns.length > 0 && (
                    <Link
                      href={`/jobs/heartbeat?agent=${agent.urlKey}`}
                      className="text-xs text-muted-foreground hover:text-foreground"
                    >
                      View all
                    </Link>
                  )}
                </div>
                {recentRuns.length === 0 ? (
                  <p className="p-4 text-sm text-muted-foreground">No heartbeats yet.</p>
                ) : (
                  recentRuns.map((run) => (
                    <Link
                      key={run.id}
                      href={heartbeatJobHref(run) ?? `/heartbeat/${run.id}`}
                      className="flex items-center justify-between p-4 text-sm hover:bg-accent/50 transition-colors"
                    >
                      <div className="space-y-0.5 min-w-0">
                        <p className="font-mono text-xs text-muted-foreground">{run.id.slice(0, 8)}…</p>
                        <p className="text-muted-foreground capitalize">{run.invocationSource.replace(/_/g, ' ')}</p>
                        <time className="text-xs text-muted-foreground" dateTime={run.startedAt.toISOString()}>
                          {run.startedAt.toLocaleString()}
                        </time>
                      </div>
                      <RunStatusBadge status={run.status} />
                    </Link>
                  ))
                )}
              </section>
            }
            clone={
              <AgentCloneForm
                sourceAgentId={agent.id}
                defaultName={`${agent.name} (copy)`}
                defaultUrlKey={suggestedCloneUrlKey}
                cloneAgentAction={cloneAgentAction}
              />
            }
            om={
              externalKind ? null : (
              <section className="border rounded-lg p-4 space-y-4">
                <div>
                  <h2 className="text-sm font-semibold">Observational Memory</h2>
                  <p className="text-xs text-muted-foreground mt-1">
                    Observer + Reflector compaction settings. When enabled, long threads auto-compress observations into reflections.
                    Mode Off applies to heartbeats only — Assistant free-chat always runs OM while an observer model is resolvable.
                  </p>
                </div>
                <AgentOmSettingsForm
                  agentId={agent.id}
                  urlKey={agent.urlKey}
                  initialMode={agentOmMode}
                  initialProviderId={agentOm?.providerId ?? null}
                  initialModelId={agentOm?.modelId ?? ''}
                  initialMaxOutputTokens={agentOm?.maxOutputTokens ?? null}
                  initialObserveAfterTokens={agentOm?.observeAfterTokens ?? null}
                  initialReflectAfterTokens={agentOm?.reflectAfterTokens ?? null}
                  initialTemperature={agentOm?.temperature ?? null}
                  companyOm={companyOm}
                  providers={providerList.map((p) => ({
                    id: p.id,
                    name: p.name,
                    type: p.type,
                    baseURL: p.baseURL,
                    isDefault: p.isDefault,
                  }))}
                  saveAction={updateAgentOmConfig}
                />
              </section>
              )
            }
          />
        }
        memory={
          <section className="border rounded-lg p-4">
            <AgentMemoryTab
              agentId={agent.id}
              urlKey={agent.urlKey}
              hasKnowledgeGraphToolset={agent.assignedToolsets.includes('knowledge-graph')}
            />
          </section>
        }
        observability={
          <AgentObservabilityTab
            agentId={agent.id}
            agentName={agent.name}
            goals={goals}
            projects={projects}
          />
        }
        mail={
          <AgentMailTab agentId={agent.id} companyId={agent.companyId} />
        }
      />
      </div>
    </>
  );
}

function DetailCard({
  label,
  value,
  mono,
}: {
  label: string;
  value: string;
  mono?: boolean;
}) {
  return (
    <div className="border rounded-lg p-4">
      <p className="text-sm text-muted-foreground">{label}</p>
      <p className={`font-medium mt-1 capitalize ${mono ? 'font-mono text-sm normal-case' : ''}`}>
        {value}
      </p>
    </div>
  );
}

function AgentStatusBadge({ status }: { status: string }) {
  const styles: Record<string, string> = {
    active: 'bg-green-100 text-green-700',
    paused: 'bg-yellow-100 text-yellow-700',
    archived: 'bg-gray-100 text-gray-700',
    pending_approval: 'bg-blue-100 text-blue-700',
  };
  return (
    <span className={`inline-flex items-center rounded-full px-2.5 py-1 text-xs font-medium ${styles[status] ?? 'bg-muted text-muted-foreground'}`}>
      {status.replace('_', ' ')}
    </span>
  );
}

function RunStatusBadge({ status }: { status: string }) {
  const styles: Record<string, string> = {
    succeeded: 'bg-green-100 text-green-700',
    failed: 'bg-red-100 text-red-700',
    running: 'bg-blue-100 text-blue-700',
    queued: 'bg-yellow-100 text-yellow-700',
  };
  return (
    <span className={`inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium ${styles[status] ?? 'bg-muted text-muted-foreground'}`}>
      {status}
    </span>
  );
}
