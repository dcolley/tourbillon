import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ROLE_DEFAULT_CORE_TOOL_IDS,
  SHARED_HEARTBEAT_CORE_TOOL_IDS,
  resolveCoreToolIds,
} from './core-tools';

describe('resolveCoreToolIds', () => {
  it('gives every role the shared heartbeat procedure tools', () => {
    for (const role of ['ceo', 'cto', 'pm', 'engineer', 'qa', 'designer', 'custom']) {
      const ids = resolveCoreToolIds({ role });
      for (const id of SHARED_HEARTBEAT_CORE_TOOL_IDS) {
        assert.ok(ids.includes(id), `${role} core missing ${id}`);
      }
    }
  });

  it('adds planner tools for ceo/cto/pm and keeps engineer core smaller', () => {
    const ceo = resolveCoreToolIds({ role: 'ceo' });
    const engineer = resolveCoreToolIds({ role: 'engineer' });
    assert.ok(ceo.includes('listGoals'));
    assert.ok(ceo.includes('createIssue'));
    assert.ok(ceo.includes('listAgents'));
    assert.ok(!engineer.includes('listGoals'));
    assert.ok(!engineer.includes('createGoal'));
    assert.ok(engineer.length < ceo.length);
  });

  it('runtimeConfig.coreTools replaces the role default and stays sorted', () => {
    const ids = resolveCoreToolIds({
      role: 'ceo',
      runtimeConfig: { coreTools: ['updateIssue', 'getInbox'] } as never,
    });
    assert.deepEqual(ids, ['getInbox', 'getToolDetails', 'listTools', 'updateIssue']);
    assert.ok(!ids.includes('listGoals'), 'override must replace the ceo planner extras');
  });

  it('chat adds the private task-list tools', () => {
    const ids = resolveCoreToolIds({ role: 'engineer' }, { chat: true });
    assert.ok(ids.includes('listMyTasks'));
    assert.ok(ids.includes('addMyTask'));
  });

  it('role defaults are deterministic', () => {
    assert.deepEqual(
      [...ROLE_DEFAULT_CORE_TOOL_IDS.engineer],
      [...SHARED_HEARTBEAT_CORE_TOOL_IDS],
    );
  });

  it('invalid runtimeConfig.coreTools falls back to the role default with a warning', () => {
    const roleDefault = resolveCoreToolIds({ role: 'engineer' });
    const invalid: unknown[] = [null, { getInbox: true }, 3, 'getInbox', ['getInbox', 1]];
    for (const coreTools of invalid) {
      const warnings: string[] = [];
      const original = console.warn;
      console.warn = (message?: unknown) => {
        warnings.push(String(message));
      };
      try {
        const ids = resolveCoreToolIds({
          role: 'engineer',
          runtimeConfig: { coreTools } as never,
        });
        assert.deepEqual(ids, roleDefault, `invalid coreTools ${JSON.stringify(coreTools)} must use the role default`);
        assert.ok(
          warnings.some((line) => line.includes('runtimeConfig.coreTools must be an array of strings')),
          `invalid coreTools ${JSON.stringify(coreTools)} must warn`,
        );
      } finally {
        console.warn = original;
      }
    }
  });
});
