/**
 * Chat ↔ Heartbeat Tool Parity.
 *
 * S1 (#189 soft-pack D): this file imported from `vitest`, which the package never
 * declared, so `pnpm test` (`node --import tsx --test`) could not load it at all.
 * Converted to node:test + node:assert/strict (the package-wide runner convention)
 * and made DB-free: tool assembly takes the agent record as a parameter, and the
 * provider/memory edges go through the ChatAssemblyDeps test seam — same offline
 * pattern as chat-controller.wiring.test.ts.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

process.env.DATABASE_URL ??= 'postgres://user:***@127.0.0.1:5432/unused';

import { CHAT_MODE_INSTRUCTIONS, createChatAgentWithSkills } from './chat-controller';
import { assembleAgentTools } from './agent-factory';
import { Memory } from '@mastra/memory';
import type { Agent as AgentRecord, LlmProvider } from '@tourbillon/db';

// Built at runtime so tooling never sees a secret-shaped literal in source.
const PROVIDER_API_KEY = ['test', 'key'].join('-');

const providerRow = {
  id: 'prov-parity',
  name: 'Parity Provider',
  type: 'openai',
  baseURL: 'http://127.0.0.1:1234/v1',
  apiKey: PROVIDER_API_KEY,
  headers: {},
  apiMode: 'chat',
  defaultModelSettings: {},
  defaultModel: null,
  isDefault: false,
  stickiness: 'off',
  stickinessHeaderName: 'x-litellm-session-id',
  createdAt: new Date(),
  updatedAt: new Date(),
} as unknown as LlmProvider;

function stubDeps() {
  const memory = new Memory({
    storage: { id: 'parity-mem', getStore: async () => undefined } as never,
    options: { lastMessages: 20 },
  });
  return {
    getMemory: async () => memory,
    resolveProviderRow: async () => ({ row: providerRow, fallbackFrom: null }),
  };
}

let urlKeyCounter = 0;

function agentRecord(overrides: {
  name: string;
  urlKey: string;
  role: string;
  assignedToolsets: string[];
  runtimeConfig?: Record<string, unknown>;
}): AgentRecord {
  return {
    id: `agent-parity-${urlKeyCounter++}`,
    companyId: 'company-parity',
    name: overrides.name,
    urlKey: overrides.urlKey,
    role: overrides.role,
    instructionsBundleSoulMd: '',
    instructionsBundleAgentsMd: '',
    assignedSkills: ['control-plane'],
    assignedToolsets: overrides.assignedToolsets,
    runtimeConfig: overrides.runtimeConfig ?? {},
    adapterType: 'lmstudio',
    adapterConfig: {},
    modelId: 'test-model',
    providerId: providerRow.id,
    active: true,
    mcpServerIds: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  } as unknown as AgentRecord;
}

// Mastra 1.78 keeps Agent tools behind listTools() (the .tools property stays empty),
// so the parity checks read the chat tool keys through that API.
async function chatToolKeys(
  agent: Awaited<ReturnType<typeof createChatAgentWithSkills>>,
): Promise<string[]> {
  const tools = await (
    agent as unknown as { listTools: (opts?: unknown) => Promise<Record<string, unknown>> }
  ).listTools();
  return Object.keys(tools);
}

describe('Chat ↔ Heartbeat Tool Parity', () => {
  describe('Tool Assignment Parity', () => {
    it('should include web-search tools in both chat and heartbeat', async () => {
      const record = agentRecord({
        name: 'Test Agent with Web Search',
        urlKey: 'test-agent-websearch',
        role: 'ceo',
        assignedToolsets: ['web-search'],
        runtimeConfig: { searxngUrl: 'http://localhost:8080' },
      });
      const companySettings = { searxngUrl: 'http://localhost:8080' } as never;

      const chatAgent = await createChatAgentWithSkills(record, { companySettings }, stubDeps());
      const heartbeatTools = await assembleAgentTools(record, { companySettings });
      const chatPermitted = await assembleAgentTools(record, { companySettings, chatTaskTools: true });

      const chatRegistered = await chatToolKeys(chatAgent);
      const heartbeatToolIds = Object.keys(heartbeatTools);

      // Both permitted sets include web-search; chat registers only the core schemas.
      assert.ok(Object.keys(chatPermitted).includes('searxngSearchTool'), 'chat must permit searxngSearchTool');
      assert.ok(heartbeatToolIds.includes('searxngSearchTool'), 'heartbeat must include searxngSearchTool');
      assert.ok(chatRegistered.includes('listToolsTool'), 'chat core keeps discovery tools registered');
      assert.ok(!chatRegistered.includes('searxngSearchTool'), 'chat step 0 does not register non-core web-search schemas');
    });

    it('should include comments tools in both chat and heartbeat', async () => {
      const record = agentRecord({
        name: 'Test Agent with Comments',
        urlKey: 'test-agent-comments',
        role: 'engineer',
        assignedToolsets: ['comments'],
      });

      const chatAgent = await createChatAgentWithSkills(record, undefined, stubDeps());
      const heartbeatTools = await assembleAgentTools(record);
      const chatPermitted = await assembleAgentTools(record, { chatTaskTools: true });

      const chatRegistered = await chatToolKeys(chatAgent);
      const heartbeatToolIds = Object.keys(heartbeatTools);

      assert.ok(Object.keys(chatPermitted).includes('addCommentTool'), 'chat must permit addCommentTool');
      assert.ok(heartbeatToolIds.includes('addCommentTool'), 'heartbeat must include addCommentTool');
      assert.ok(!chatRegistered.includes('addCommentTool'), 'chat step 0 does not register non-core addComment');
    });

    it('should NOT include web-search when toolset is not assigned', async () => {
      const record = agentRecord({
        name: 'Test Agent without Web Search',
        urlKey: 'test-agent-no-websearch',
        role: 'engineer',
        assignedToolsets: [],
      });

      const chatAgent = await createChatAgentWithSkills(record, undefined, stubDeps());
      const heartbeatTools = await assembleAgentTools(record);

      const chatRegistered = await chatToolKeys(chatAgent);
      const chatPermitted = Object.keys(await assembleAgentTools(record, { chatTaskTools: true }));
      const heartbeatToolIds = Object.keys(heartbeatTools);

      // Non-vacuity guard (S189-S1a): the negative asserts below pass trivially if the
      // tool lists come back empty, so pin an always-present meta tool first.
      assert.ok(chatRegistered.includes('listToolsTool'), 'chat tool list must be populated (meta tool present)');
      assert.ok(heartbeatToolIds.includes('getToolDetailsTool'), 'heartbeat tool list must be populated (meta tool present)');

      assert.ok(!chatPermitted.includes('searxngSearchTool'), 'chat must not permit searxngSearchTool');
      assert.ok(!heartbeatToolIds.includes('searxngSearchTool'), 'heartbeat must not include searxngSearchTool');
    });

    it('should include approvals tools in both chat and heartbeat', async () => {
      const record = agentRecord({
        name: 'Test Agent with Approvals',
        urlKey: 'test-agent-approvals',
        role: 'ceo',
        assignedToolsets: ['approvals'],
      });

      const chatAgent = await createChatAgentWithSkills(record, undefined, stubDeps());
      const heartbeatTools = await assembleAgentTools(record);

      const chatRegistered = await chatToolKeys(chatAgent);
      const chatPermitted = Object.keys(await assembleAgentTools(record, { chatTaskTools: true }));
      const heartbeatToolIds = Object.keys(heartbeatTools);

      assert.ok(chatPermitted.includes('createApprovalTool'), 'chat must permit createApprovalTool');
      assert.ok(heartbeatToolIds.includes('createApprovalTool'), 'heartbeat must include createApprovalTool');
      assert.ok(!chatRegistered.includes('createApprovalTool'), 'chat step 0 does not register non-core approvals');
    });

    it('should have equal tool sets for same agent config', async () => {
      const record = agentRecord({
        name: 'Test Agent Full Config',
        urlKey: 'test-agent-full',
        role: 'ceo',
        assignedToolsets: ['web-search', 'comments', 'approvals', 'roster'],
        runtimeConfig: { searxngUrl: 'http://localhost:8080' },
      });
      const companySettings = { searxngUrl: 'http://localhost:8080' } as never;

      const chatAgent = await createChatAgentWithSkills(record, { companySettings }, stubDeps());
      const heartbeatTools = await assembleAgentTools(record, { companySettings });
      const chatPermittedTools = await assembleAgentTools(record, { companySettings, chatTaskTools: true });

      const chatRegistered = await chatToolKeys(chatAgent);
      const chatToolIds = new Set(Object.keys(chatPermittedTools));
      const heartbeatToolIds = new Set(Object.keys(heartbeatTools));

      // TASK-1: chat runs the heartbeat toolset PLUS the seven private chat-task list tools.
      // (The private list is chat-only — never company issues, never the heartbeat loop.)
      const CHAT_TASK_TOOL_IDS = ['listMyTasks', 'getMyTask', 'addMyTask', 'updateMyTask', 'completeMyTask', 'cancelMyTask', 'pauseMyTask', 'prioritizeMyTask'];
      assert.equal(chatToolIds.size, heartbeatToolIds.size + CHAT_TASK_TOOL_IDS.length);

      // All heartbeat tools should be in chat
      for (const toolId of heartbeatToolIds) {
        assert.ok(chatToolIds.has(toolId), `chat must include heartbeat tool ${toolId}`);
      }
      // ...plus the seven list tools in chat, and none of them in the heartbeat set.
      for (const toolId of CHAT_TASK_TOOL_IDS) {
        assert.ok(chatToolIds.has(toolId), `chat must include chat-task tool ${toolId}`);
        assert.ok(!heartbeatToolIds.has(toolId), `heartbeat must not include chat-task tool ${toolId}`);
      }
      assert.ok(chatRegistered.length < chatToolIds.size, 'chat Agent registers the core subset, not every permitted schema');
    });

    it('createChatAgentWithSkills wires chat core tools and on-demand processors', async () => {
      const record = agentRecord({
        name: 'Test Agent Wiring',
        urlKey: 'test-agent-on-demand-wiring',
        role: 'engineer',
        assignedToolsets: ['comments'],
      });
      const chatAgent = await createChatAgentWithSkills(record, undefined, stubDeps());
      const chatRegistered = await chatToolKeys(chatAgent);
      assert.ok(chatRegistered.includes('listMyTasks'), 'chat: true keeps the private task-list tools in the core set');
      assert.ok(chatRegistered.includes('listToolsTool'));
      assert.ok(!chatRegistered.includes('addCommentTool'), 'non-core schemas stay off the chat Agent tool map');

      const processors = await (
        chatAgent as unknown as { listConfiguredInputProcessors: () => Promise<Array<{ id?: string }>> }
      ).listConfiguredInputProcessors();
      const ids = processors.map((processor) => processor.id);
      assert.equal(ids[0], 'snapshot-always-visible-request-tools');
      assert.equal(ids[1], 'tool-search');
      assert.equal(ids[2], 'restore-core-tools');
      assert.equal(ids[3], 'tool-schema-stats');
      assert.ok(ids.includes('token-limiter'), 'on-demand processors are prepended ahead of the chat limiter');
    });
  });

  describe('Meta-tools Always Available', () => {
    it('should include listTools and getToolDetails in both modes', async () => {
      const record = agentRecord({
        name: 'Test Agent Minimal',
        urlKey: 'test-agent-minimal',
        role: 'engineer',
        assignedToolsets: [],
      });

      const chatAgent = await createChatAgentWithSkills(record, undefined, stubDeps());
      const heartbeatTools = await assembleAgentTools(record);

      const chatToolIds = await chatToolKeys(chatAgent);
      const heartbeatToolIds = Object.keys(heartbeatTools);

      for (const expected of ['listToolsTool', 'getToolDetailsTool']) {
        assert.ok(chatToolIds.includes(expected), `chat must include ${expected}`);
        assert.ok(heartbeatToolIds.includes(expected), `heartbeat must include ${expected}`);
      }
    });
  });
});

// ─── #242 (CHAT-TASK-HANDOFF): simple-vs-non-trivial handoff wording ────────
// The Concierge/live chat prompt must tell the agent to hand NON-TRIVIAL asks to addMyTask
// (async Run Task / taskRunner) and stop in-turn, keep SIMPLE asks live, and never loop the
// same exploratory tool in chat. These pins fail if the wording is silently deleted.
//
// S243-S1 (#243 soft-pack): pins assert the distinctive PREDICATE phrases of each rule, not the
// section labels/keywords — deleting the actual simple-vs-non-trivial / stop-in-turn /
// no-repeat-tool clause (or silently softening it) must fail the test, not just renaming it.

describe('CHAT_MODE_INSTRUCTIONS — chat-task handoff wording (#242, S243-S1/S4 pins)', () => {
  it('routes non-trivial asks to addMyTask / Run Task and stops in-turn work', () => {
    assert.match(CHAT_MODE_INSTRUCTIONS, /Simple vs non-trivial — hand off to Run Task/);
    // The NON-TRIVIAL definition itself (not just the "non-trivial" label).
    assert.match(
      CHAT_MODE_INSTRUCTIONS,
      /NON-TRIVIAL asks \(multi-step investigation, planning that adapts across goals\/issues, anything needing a tool loop\)/,
    );
    // The anti-grind clause + queue entry point + what the human is told + the stop rule.
    assert.match(CHAT_MODE_INSTRUCTIONS, /do \*\*not\*\* grind the loop in the interactive turn/);
    assert.match(CHAT_MODE_INSTRUCTIONS, /call `addMyTask` with an imperative title/);
    assert.match(CHAT_MODE_INSTRUCTIONS, /queued for Run Task \/ taskRunner/);
    assert.match(CHAT_MODE_INSTRUCTIONS, /progress will come back as `<task-progress …>` updates/);
    assert.match(CHAT_MODE_INSTRUCTIONS, /then \*\*STOP\*\* — do not keep working it in-turn/);
  });

  it('keeps simple asks in the live turn and queues the SECOND exploratory call on the same question', () => {
    // The SIMPLE side must carry its own predicate: one-shot answer lives in the live turn, and
    // one clarifying read stays live (the "one read" boundary, made explicit — S243-S4).
    assert.match(CHAT_MODE_INSTRUCTIONS, /SIMPLE asks \(answerable in one shot/);
    assert.match(CHAT_MODE_INSTRUCTIONS, /one clarifying read on the way to the answer stays live/);
    assert.match(CHAT_MODE_INSTRUCTIONS, /answer them in this live turn/);
    // The no-loop rule: repeat ban + the tightened 2nd-call trigger + the queue-not-loop action.
    assert.match(
      CHAT_MODE_INSTRUCTIONS,
      /Do \*\*not\*\* call the same exploratory\/read tool repeatedly in one live chat turn/,
    );
    assert.match(CHAT_MODE_INSTRUCTIONS, /\*\*second exploratory call on the same question\*\*/);
    assert.match(CHAT_MODE_INSTRUCTIONS, /queue it via `addMyTask` instead of looping/);
  });

  it('S243-S4: autonomous-work suggestion routes to addMyTask / Run Task, NOT Wake / Run heartbeat', () => {
    // The old competing "using Wake / Run heartbeat" suggestion must stay replaced, not restored
    // next to the new handoff rule (two contradictory suggestions = the agent flips a coin).
    assert.match(
      CHAT_MODE_INSTRUCTIONS,
      /autonomous work done, suggest assigning an issue or queueing it with `addMyTask` \(background Run Task\)/,
    );
    assert.match(CHAT_MODE_INSTRUCTIONS, /do \*\*not\*\* suggest Wake \/ Run heartbeat for chat to-dos/);
    // S245-S1 (#245 gate M7 survivor): the match-pins above only prove the NEW bullet is
    // present. If the old competing "…or using Wake / Run heartbeat." suggestion were restored
    // ALONGSIDE the new one, every match-pin still passed and the agent flipped a coin between
    // two contradictory suggestions. The negative pin makes that restoration RED — note it
    // targets the old suggestion's exact wording (`using Wake / Run heartbeat`), not the bare
    // phrase, which legitimately survives inside the new bullet's prohibition clause.
    assert.doesNotMatch(CHAT_MODE_INSTRUCTIONS, /using Wake \/ Run heartbeat/);
  });
});


describe('#339 concierge honesty instructions', () => {
  it('pins the answer-every-message + no-fake-restart copy', () => {
    assert.match(CHAT_MODE_INSTRUCTIONS, /Each queued user message gets its OWN answer/);
    assert.match(CHAT_MODE_INSTRUCTIONS, /never tell the human a task is "running again"/);
    assert.match(CHAT_MODE_INSTRUCTIONS, /only taskRunner's claim sets `in_progress`/);
  });
});


// ─── #342 (TASKS VS ISSUES): one glossary, never crossed ─────────────────────
// The concierge was answering "what is on the task list" with board issues and
// "what issues are open" with chat tasks (Derek, 6 Nov). CHAT_MODE_INSTRUCTIONS must
// define BOTH terms in one place, route each phrasing to the right tool family, keep
// "list" requests read-only, and keep the go-between rule (#340) visible. These pins
// fail if the glossary is silently deleted or softened.

describe('#342 concierge tasks-vs-issues glossary', () => {
  it('defines Tasks = private chat list run by taskRunner, with the task tools and statuses', () => {
    assert.match(CHAT_MODE_INSTRUCTIONS, /### Tasks vs issues — one glossary, never crossed \(#342\)/);
    assert.match(CHAT_MODE_INSTRUCTIONS, /\*\*Tasks\*\* = YOUR private chat task list/);
    assert.match(CHAT_MODE_INSTRUCTIONS, /executed in the background by taskRunner as \*\*Run Tasks\*\*/);
    assert.match(CHAT_MODE_INSTRUCTIONS, /`addMyTask` \/ `listMyTasks` \/ `updateMyTask`/);
    // Statuses from CHAT_TASK_STATUSES (+ the parked product word on waiting_on_user).
    assert.match(CHAT_MODE_INSTRUCTIONS, /`pending` \(queued\)/);
    assert.match(CHAT_MODE_INSTRUCTIONS, /`in_progress` \(taskRunner is actually running it — only its claim sets this\)/);
    assert.match(CHAT_MODE_INSTRUCTIONS, /`waiting_on_user` \(parked/);
    assert.match(CHAT_MODE_INSTRUCTIONS, /`done`, `cancelled`/);
  });

  it('defines Issues = company board work items with identifiers, projects, goals, assignees', () => {
    assert.match(CHAT_MODE_INSTRUCTIONS, /\*\*Issues\*\* = company board work items for agents/);
    assert.match(CHAT_MODE_INSTRUCTIONS, /issue identifiers/);
    assert.match(CHAT_MODE_INSTRUCTIONS, /projects, goals and assignees/);
    assert.match(CHAT_MODE_INSTRUCTIONS, /They live on the Control Plane board; they are NOT your chat to-dos\./);
  });

  it('routes the two phrasings apart — task list never lists issues, open issues never lists tasks', () => {
    assert.match(
      CHAT_MODE_INSTRUCTIONS,
      /"what is on the task list".*→ `listMyTasks` ONLY — never list issues for it/,
    );
    assert.match(
      CHAT_MODE_INSTRUCTIONS,
      /"what issues are open".*→ the issue tools \(`getInbox`, `search`\) — never list chat tasks for it/,
    );
    assert.match(CHAT_MODE_INSTRUCTIONS, /you never answer one with the other/);
  });

  it('keeps list requests read-only and failure reporting on the go-between path (#340)', () => {
    assert.match(CHAT_MODE_INSTRUCTIONS, /A "list" request is READ-ONLY/);
    assert.match(
      CHAT_MODE_INSTRUCTIONS,
      /Never mutate anything \(`updateMyTask` \/ `addMyTask` \/ `completeMyTask` \/ `cancelMyTask`\) as the answer to a list request/,
    );
    assert.match(CHAT_MODE_INSTRUCTIONS, /be the go-between \(#340\)/);
    assert.match(CHAT_MODE_INSTRUCTIONS, /Do \*\*not\*\* invent a recovery plan/);
    assert.match(CHAT_MODE_INSTRUCTIONS, /"create a new minimal task…"/);
  });

  it('names only tools that exist — no stale backticked tool references (audit pin)', () => {
    // Every camelCase backticked token in the prompt must be a tool that exists (or the
    // taskRunner concept). A stale reference like the old `searchIssues` (there is no such
    // tool — the company search tool is `search`) turns this RED until it is fixed or the
    // name is genuinely added to the tool surface.
    const EXISTING = new Set([
      'listMyTasks', 'getMyTask', 'addMyTask', 'updateMyTask', 'completeMyTask', 'cancelMyTask',
      'pauseMyTask', 'prioritizeMyTask',
      'getInbox', 'getHeartbeatContext', 'getComments', 'updateIssue', 'createIssue',
      'createSubtask', 'getMessages', 'getSkill', 'listTools', 'getToolDetails',
      'taskRunner',
    ]);
    const names = new Set<string>();
    const re = /`([a-z][a-z0-9]*(?:[A-Z][a-zA-Z0-9]*)+)`/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(CHAT_MODE_INSTRUCTIONS)) !== null) names.add(m[1]!);
    assert.ok(names.size >= 10, 'audit pin must actually see the tool references');
    for (const name of names) {
      assert.ok(EXISTING.has(name), `CHAT_MODE_INSTRUCTIONS references unknown tool \`${name}\``);
    }
    // The known-stale name must stay gone.
    assert.doesNotMatch(CHAT_MODE_INSTRUCTIONS, /searchIssues/);
    // And the routing tools must be present by name (deleting them re-points the agent
    // at nothing — this makes silent deletion RED, not just an unknown-name RED).
    for (const expected of ['listMyTasks', 'addMyTask', 'updateMyTask', 'getInbox', 'search']) {
      assert.ok(CHAT_MODE_INSTRUCTIONS.includes(expected), `prompt lost the tool name ${expected}`);
    }
  });
});
