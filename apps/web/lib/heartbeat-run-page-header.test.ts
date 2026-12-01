/**
 * TB-386 (MUST-6 + soft S3): the heartbeat run page header.
 *
 * The server component is invoked directly (no DOM, no Next runtime) with its data
 * layer mocked through Module.prototype.require — the same technique as
 * app/api/board-guarded-routes.test.ts. The returned React element tree is then
 * walked structurally:
 *
 *  - MUST-6 (B01 killer): `HeartbeatRunStatusLive` must be present in the page tree
 *    with the run's id/status props, BEFORE and OUTSIDE `JobDetailLive`. The Overview
 *    / Observability Tabs render inside JobDetailLive, so an island that is not in
 *    that subtree cannot be hidden by a tab switch — this is the "badge shows on
 *    Observability" placement pin. Replacing the island with {null} goes RED here.
 *  - soft S3: a run whose companyId is not the ACTIVE company must hit notFound()
 *    (NEXT_NOT_FOUND), so a foreign status can never be SSR'd into the header.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import * as React from 'react';

// tsx compiles the page's JSX with the classic transform (tsconfig jsx: preserve),
// which references a React global — same setup as agent-chat-composer-live.test.ts.
(globalThis as { React?: unknown }).React = React;

type AnyEl = { type: unknown; props?: { children?: unknown } };

function collectOrdered(node: unknown, out: AnyEl[]): void {
  if (node == null || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) collectOrdered(child, out);
    return;
  }
  const el = node as AnyEl;
  if ('type' in el && 'props' in el) {
    out.push(el);
    // Recurse through ALL elements, including host tags (type: 'div') — pruning those
    // hides everything rendered inside layout divs.
    collectOrdered(el.props?.children, out);
  }
}

function typeName(type: unknown): string | undefined {
  if (typeof type === 'function') return type.name;
  if (type && typeof type === 'object') {
    const t = type as { name?: string; render?: { name?: string } };
    return t.name ?? t.render?.name;
  }
  return undefined;
}

function findByType(els: AnyEl[], name: string): AnyEl | undefined {
  return els.find((e) => typeName(e.type) === name);
}

describe('heartbeat run page header (TB-386 MUST-6 + S3)', () => {
  let page: (props: {
    params: Promise<{ runId: string }>;
    searchParams: Promise<Record<string, string | undefined>>;
  }) => Promise<unknown>;
  let restoreRequire: () => void = () => {};

  const state: {
    activeCompanyId: string;
    run: Record<string, unknown> | null;
    snapshot: Record<string, unknown>;
  } = {
    activeCompanyId: 'company-a',
    run: null,
    snapshot: {
      state: 'completed',
      attemptsMade: 0,
      timestamp: 0,
      processedOn: null,
      finishedOn: null,
      logs: [],
      heartbeatRun: null,
    },
  };

  const makeRun = (companyId: string) => ({
    id: 'run-a',
    companyId,
    status: 'running',
    invocationSource: 'timer',
    errorText: null,
    contextSnapshot: {},
    startedAt: 0,
    finishedAt: null,
  });

  before(async () => {
    const Module = require('module');
    const originalRequire = Module.prototype.require;
    // Two matcher shapes, deliberately narrow (an over-broad endsWith on 'jobs' once
    // swallowed './heartbeat-run-status-live'):
    //   lib names  → require id under a lib/ directory: '@/lib/jobs', '/abs/lib/company'
    //   file names → require id under a folder, ending in the exact file name.
    const libNames = new Set(['heartbeats', 'jobs', 'company', 'wake-context-summary']);
    const fileNames = new Set([
      'job-detail-live',
      'chat-page-context',
      'open-in-chat-button',
      'heartbeat-run-header-actions',
      'heartbeat-run-query-toast',
    ]);

    const mocks: Record<string, () => unknown> = {
      heartbeats: () => ({
        getHeartbeatRun: async (runId: string) =>
          state.run && state.run.id === runId ? { run: state.run, agent: null } : null,
        getHeartbeatTaskId: () => null,
        heartbeatJobListState: () => 'completed',
      }),
      jobs: () => ({ getJobLiveSnapshot: async () => state.snapshot }),
      company: () => ({
        requireBoardSession: async () => {},
        getActiveCompany: async () => ({ id: state.activeCompanyId }),
      }),
      'wake-context-summary': () => ({ wakeContextSummary: () => null }),
      'job-detail-live': () => ({ JobDetailLive: function JobDetailLive() { return null; } }),
      'chat-page-context': () => ({ ChatPageContext: function ChatPageContext() { return null; } }),
      'open-in-chat-button': () => ({ OpenInChatButton: function OpenInChatButton() { return null; } }),
      'heartbeat-run-header-actions': () => ({
        HeartbeatRunHeaderActions: function HeartbeatRunHeaderActions() { return null; },
      }),
      'heartbeat-run-query-toast': () => ({
        HeartbeatRunQueryToast: function HeartbeatRunQueryToast() { return null; },
      }),
    };
    const mockedNames = [...libNames, ...fileNames];
    Module.prototype.require = function (id: string) {
      for (const name of mockedNames) {
        const hit = libNames.has(name)
          ? id.endsWith(`/lib/${name}`)
          : /\/[^/]+\/[^/]*$/.test(id) && id.endsWith(`/${name}`);
        if (hit) return mocks[name]();
      }
      return originalRequire.apply(this, arguments as unknown as [string]);
    };
    restoreRequire = () => {
      Module.prototype.require = originalRequire;
    };

    const island = await import('../app/(dashboard)/heartbeat/[runId]/heartbeat-run-status-live');
    assert.equal(typeof island.HeartbeatRunStatusLive, 'function');
    page = (await import('../app/(dashboard)/heartbeat/[runId]/page')).default;
  });

  after(() => restoreRequire());

  const isNotFound = (err: unknown) => {
    const e = err as { digest?: string; message?: string };
    const blob = `${e.digest ?? ''} ${e.message ?? ''}`;
    // Next throws NEXT_NOT_FOUND (digest) / NEXT_HTTP_ERROR_FALLBACK;404 depending on version.
    return /NEXT_NOT_FOUND|NEXT_HTTP_ERROR_FALLBACK;404/.test(blob);
  };

  const call = () =>
    page({
      params: Promise.resolve({ runId: 'run-a' }),
      searchParams: Promise.resolve({}),
    });

  it('renders HeartbeatRunStatusLive in the page header, outside JobDetailLive (B01 killer)', async () => {
    state.activeCompanyId = 'company-a';
    state.run = makeRun('company-a');
    const tree = await call();
    const els: AnyEl[] = [];
    collectOrdered(tree, els);

    const island = els.find((e) => typeName(e.type) === 'HeartbeatRunStatusLive');
    // (Name match, not identity: the page requires the island through the CJS cache
    // while this file loaded it via dynamic import — two instances of the module.)
    assert.ok(
      island,
      'the header must render HeartbeatRunStatusLive — removing it (B01: {null}) hides the run status on both tabs',
    );
    assert.equal((island.props as { runId?: string }).runId, 'run-a');
    assert.equal((island.props as { initialStatus?: string }).initialStatus, 'running');

    const detail = findByType(els, 'JobDetailLive');
    assert.ok(detail, 'the page must still render JobDetailLive (the tabbed body)');
    const insideDetail: AnyEl[] = [];
    collectOrdered(detail.props?.children, insideDetail);
    assert.equal(
      insideDetail.some((e) => typeName(e.type) === 'HeartbeatRunStatusLive'),
      false,
      'the badge must not live inside JobDetailLive — the Overview/Observability Tabs render there, so a tab switch would hide it',
    );
    assert.ok(
      els.indexOf(island) < els.indexOf(detail),
      'the badge must sit in the header section before the tabbed body',
    );
  });

  it("SSR-404s when the run belongs to another company than the active one (S3)", async () => {
    state.activeCompanyId = 'company-a';
    state.run = makeRun('company-b');
    await assert.rejects(
      call(),
      isNotFound,
      "a foreign company's run id must not SSR into the header",
    );
  });

  it('renders normally when the run belongs to the active company', async () => {
    state.activeCompanyId = 'company-a';
    state.run = makeRun('company-a');
    const tree = await call();
    const els: AnyEl[] = [];
    collectOrdered(tree, els);
    assert.ok(els.find((e) => typeName(e.type) === 'HeartbeatRunStatusLive'));
  });

  it('404s for an unknown run id', async () => {
    state.activeCompanyId = 'company-a';
    state.run = null;
    await assert.rejects(
      call(),
      isNotFound,
    );
  });
});
