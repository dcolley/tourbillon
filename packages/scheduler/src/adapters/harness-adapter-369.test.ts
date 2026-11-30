/**
 * PTTP-4 (#369) N03/N20: runWithHarness carries the controller's final assistant text onto
 * HarnessRunResult.outputText. Drives the REAL runWithHarness with a stubbed controller,
 * session and headless drive, feeding assistant controller events through onEvent.
 *
 * Mutant-proof (gate mutants N03 @ adapters/harness-adapter.ts:166, N20 @ :214):
 *  - deleting the `assistantOutput = rememberHarnessAssistantText(...)` line in onEvent
 *    leaves result.outputText undefined;
 *  - deleting the `...(assistantOutput ? { outputText: assistantOutput } : {})` spread in the
 *    success return leaves result.outputText undefined.
 * Non-assistant events must never overwrite the output.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import Module from 'node:module';

const req = createRequire(import.meta.url);
const realMastra = req('@tourbillon/mastra') as Record<string, unknown>;
const originalRequire = Module.prototype.require;

describe('harness-adapter PTTP-4 result text (#369)', () => {
  let runWithHarness: typeof import('./harness-adapter').runWithHarness;
  let restored = false;

  const eventsFed: unknown[] = [];

  before(async () => {
    Module.prototype.require = function (this: { filename?: string }, id: string) {
      if (!this?.filename?.endsWith('adapters/harness-adapter.ts')) {
        return originalRequire.apply(this, arguments as unknown as [string]);
      }
      if (id === '@tourbillon/mastra') {
        return {
          ...realMastra,
          createTourbillonController: async () => ({
            init: async () => undefined,
            createSession: async () => ({
              getCurrentRunId: () => 'harness-run-9',
              run: { getTraceId: () => null },
              getWorkspace: () => undefined,
            }),
            getWorkspace: () => undefined,
            getAgent: () => undefined,
            destroy: async () => undefined,
          }),
          ensureControllerThread: async () => undefined,
          clearAllHeartbeatThreads: async () => undefined,
          buildControllerCwd: async () => '/tmp/tb369-adapter-cwd',
          persistHarnessRunId: async () => undefined,
          writeHarnessObservabilityEvent: () => undefined,
          createHeartbeatRuntimeContext: () => ({}),
          buildHeartbeatTracingOptions: () => undefined,
          createHeartbeatTraceId: () => 'aabbccddeeff0011',
        };
      }
      if (id === '../harness-session-drive' || id.endsWith('/harness-session-drive')) {
        return {
          driveSessionHeadless: async (
            _session: unknown,
            _message: string,
            _ctx: unknown,
            onEvent: (event: unknown) => void,
          ) => {
            const feed = (event: unknown) => {
              eventsFed.push(event);
              onEvent(event);
            };
            feed({ type: 'tool_execution_end', toolName: 'listMyTasks' });
            feed({
              type: 'message_update',
              message: { role: 'assistant', content: [{ type: 'text', text: 'intermediate draft' }] },
            });
            feed({ type: 'message_end', message: { role: 'user', content: 'tool echo, must be ignored' } });
            feed({
              type: 'message_end',
              message: { role: 'assistant', content: [{ type: 'text', text: 'HARNESS-N03-FINAL' }] },
            });
            return { finishReason: 'complete', inputTokens: 3, outputTokens: 4 };
          },
        };
      }
      return originalRequire.apply(this, arguments as unknown as [string]);
    };
    restored = true;
    ({ runWithHarness } = await import('./harness-adapter'));
  });

  after(() => {
    if (restored) {
      Module.prototype.require = originalRequire;
    }
  });

  it('runWithHarness surfaces the last assistant controller text as outputText', async () => {
    const agentRecord = {
      id: 'agent-h',
      companyId: 'company-1',
      name: 'Harness',
      urlKey: 'harness',
      status: 'active',
      adapterType: 'harness_local',
      adapterConfig: {},
      modelId: 'local/model',
      runtimeConfig: { timeout: { heartbeatSec: 300 } },
    } as never;

    const result = await runWithHarness(
      agentRecord,
      {
        wake: {
          agentId: 'agent-h',
          companyId: 'company-1',
          invocationSource: 'on_demand',
          wakeReason: 'on_demand',
        } as never,
        wakeMessage: 'do the work',
        runId: 'run-9',
        apiKey: '***',
      },
      { allowedMcpServerIds: [] },
    );

    assert.equal(result.finishReason, 'complete');
    assert.equal(result.outputText, 'HARNESS-N03-FINAL');
    assert.match(result.threadId, /^hb-run-9/);
    assert.equal(result.harnessRunId, 'harness-run-9');
    // The user-role event was fed but never captured as output.
    assert.ok(eventsFed.length === 4);
  });
});
