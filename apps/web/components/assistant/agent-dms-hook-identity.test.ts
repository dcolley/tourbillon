/**
 * #373: useAgentDms itself, through its poll timer and a stub fetch.
 * An identical tick must keep the state object already rendered (no re-render).
 * A changed tick must render a new one.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';
import { act } from 'react';
import type { AgentDm } from '@/lib/assistant/agent-dms';
import { bootLinkedom } from './linkedom-test-dom';
import { useAgentDms, type AgentDmsState } from './use-agent-dms';

function mail(body: string): AgentDm {
  return {
    id: 'm1',
    companyId: 'co',
    fromAgentId: 'a',
    toAgentId: 'b',
    body,
    inReplyTo: null,
    createdAt: '2026-11-28T12:00:00.000Z',
    fromAgent: { id: 'a', name: 'Ada', urlKey: 'ada' },
    toAgent: { id: 'b', name: 'Gus', urlKey: 'gus' },
  };
}

describe('#373 useAgentDms poll identity', () => {
  let createRoot: Awaited<ReturnType<typeof bootLinkedom>>['createRoot'];
  let host: HTMLElement;
  let restoreDom: () => Promise<void> = async () => {};
  let root: ReturnType<Awaited<ReturnType<typeof bootLinkedom>>['createRoot']> | null = null;
  const queue: Array<(mails: AgentDm[]) => void> = [];

  const fetchImpl: typeof fetch = () =>
    new Promise((resolve) => {
      queue.push((mails) => {
        resolve(new Response(JSON.stringify({ mails }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
      });
    });

  before(async () => {
    (globalThis as { React?: unknown }).React = React;
    const booted = await bootLinkedom();
    createRoot = booted.createRoot;
    host = booted.host;
    restoreDom = booted.restore;
  });

  after(async () => {
    if (root) {
      const current = root;
      root = null;
      await act(async () => {
        current.unmount();
      });
    }
    await restoreDom();
  });

  async function waitForFetch(n: number) {
    const start = Date.now();
    while (queue.length < n && Date.now() - start < 500) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  it('an identical poll keeps the state object; a changed poll replaces it', async () => {
    const seen: Array<AgentDmsState & { refresh: () => void }> = [];
    function Probe() {
      const dms = useAgentDms('co', 'agent-1', { fetchImpl, intervalMs: 80 });
      seen.push(dms);
      return React.createElement('span', { 'data-dm-status': dms.status });
    }
    root = createRoot(host);
    await act(async () => {
      root!.render(React.createElement(Probe));
    });
    assert.equal(queue.length, 1);
    await act(async () => {
      queue[0]!([mail('hello')]);
      await Promise.resolve();
    });
    const ready = seen.length;
    assert.equal(seen.at(-1)!.status, 'ready');
    assert.equal(seen.at(-1)!.mails[0]!.body, 'hello');
    const settled = seen.at(-1)!;
    const mails = settled.mails;

    await act(async () => {
      await waitForFetch(2);
      queue[queue.length - 1]!([mail('hello')]);
      await Promise.resolve();
    });
    assert.ok(queue.length >= 2, 'the poll timer fires another read');
    assert.equal(seen.length, ready, 'an identical poll does not re-render');
    assert.equal(seen.at(-1), settled, 'the hook state object is the one already shown');
    assert.equal(seen.at(-1)!.mails, mails);

    const beforeChange = queue.length;
    await act(async () => {
      await waitForFetch(beforeChange + 1);
      queue[queue.length - 1]!([mail('hello!')]);
      await Promise.resolve();
    });
    assert.ok(seen.length > ready, 'a changed poll re-renders');
    assert.notEqual(seen.at(-1), settled);
    assert.notEqual(seen.at(-1)!.mails, mails);
    assert.equal(seen.at(-1)!.mails[0]!.body, 'hello!');
  });
});
