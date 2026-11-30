/**
 * #373: the 5s DM poll must keep the previous mails array when the payload is unchanged.
 * A new array on every tick re-rendered the transcript while the user was typing.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AgentDm } from '@/lib/assistant/agent-dms';
import { retainAgentDmList } from './use-agent-dms';

function mail(id: string, body: string, extra: Partial<AgentDm> = {}): AgentDm {
  return {
    id,
    companyId: 'co',
    fromAgentId: 'a',
    toAgentId: 'b',
    body,
    inReplyTo: null,
    createdAt: '2026-11-28T12:00:00.000Z',
    fromAgent: { id: 'a', name: 'Ada', urlKey: 'ada' },
    toAgent: { id: 'b', name: 'Gus', urlKey: 'gus' },
    ...extra,
  };
}

describe('#373 retainAgentDmList', () => {
  it('returns the previous array when a poll repeats the same DMs', () => {
    const previous = [mail('m1', 'hello'), mail('m2', 'world')];
    const polled = [mail('m1', 'hello'), mail('m2', 'world')];
    const kept = retainAgentDmList(previous, polled);
    assert.equal(kept, previous);
    assert.equal(kept[0], previous[0]);
    assert.equal(kept[1], previous[1]);
  });

  it('returns the same reference when the poll hands back the same array', () => {
    const previous = [mail('m1', 'hello')];
    assert.equal(retainAgentDmList(previous, previous), previous);
    const empty: AgentDm[] = [];
    assert.equal(retainAgentDmList(empty, []), empty);
  });

  it('returns the new array when a body, party, or row changes', () => {
    const previous = [mail('m1', 'hello'), mail('m2', 'world')];
    const edited = retainAgentDmList(previous, [mail('m1', 'hello'), mail('m2', 'world!')]);
    assert.notEqual(edited, previous);
    assert.equal(edited[1]!.body, 'world!');

    const renamed = retainAgentDmList(previous, [
      mail('m1', 'hello', { fromAgent: { id: 'a', name: 'Augusta', urlKey: 'ada' } }),
      mail('m2', 'world'),
    ]);
    assert.notEqual(renamed, previous);
    assert.equal(renamed[0]!.fromAgent?.name, 'Augusta');

    const added = retainAgentDmList(previous, [...previous, mail('m3', 'new')]);
    assert.equal(added.length, 3);
    assert.notEqual(added, previous);
  });
});
