import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  testHarnessConnection,
  type ProbeFetch,
  type ProbeFetchInit,
  type ProbeFetchResponse,
} from './connection-test';

const SECRET = 'sup3rs3crettoken1234567890';

interface FakeCall {
  url: string;
  init: ProbeFetchInit;
}

function makeFetch(routes: Array<{ match: (url: string) => boolean; respond: (init: ProbeFetchInit) => ProbeFetchResponse | Promise<ProbeFetchResponse> }>) {
  const calls: FakeCall[] = [];
  const fetchImpl: ProbeFetch = async (url, init) => {
    calls.push({ url, init });
    const route = routes.find((r) => r.match(url));
    if (!route) throw new Error(`unmatched probe URL: ${url}`);
    return route.respond(init);
  };
  return { fetchImpl, calls };
}

const res = (status: number, body = ''): ProbeFetchResponse => ({ status, text: async () => body });

const HERMES_REMOTE = {
  harness: 'hermes',
  mode: 'remote',
  harnessBaseUrl: 'https://hermes.example.ts.net',
  apiToken: SECRET,
};
const OPENCODE_REMOTE = {
  harness: 'opencode',
  mode: 'remote',
  harnessBaseUrl: 'https://opencode.example.ts.net',
  apiToken: SECRET,
};
const HERMES_LOCAL_CMD = {
  harness: 'hermes',
  mode: 'local',
  command: 'hermes run --in -',
};

test('hermes local http bind: agent card ok, token check skipped, callback gated ok', async () => {
  const { fetchImpl, calls } = makeFetch([
    { match: (u) => u.endsWith('/.well-known/agent.json'), respond: () => res(200, JSON.stringify({ name: 'hermes-agent' })) },
    { match: (u) => u.includes('/api/harness/callback/tools'), respond: () => res(401) },
  ]);
  const { results } = await testHarnessConnection(
    { harness: 'hermes', mode: 'local', localBaseUrl: 'http://127.0.0.1:9119' },
    { deps: { fetchImpl } },
  );
  assert.deepEqual(
    results.map((r) => [r.probe, r.status]),
    [
      ['agentCard', 'ok'],
      ['auth', 'skipped'],
      ['callback', 'ok'],
    ],
  );
  // 401 on the callback is the *expected* gated answer.
  assert.match(results[2]!.detail, /gated/);
  // Only two legs: no forward POST without a token.
  assert.equal(calls.length, 2);
});

test('hermes remote: agent card + benign tasks/get auth, token never in results', async () => {
  const { fetchImpl, calls } = makeFetch([
    { match: (u) => u.endsWith('/.well-known/agent.json'), respond: () => res(200, JSON.stringify({ name: 'hermes' })) },
    { match: (u) => u === 'https://hermes.example.ts.net/', respond: () => res(200, JSON.stringify({ jsonrpc: '2.0', id: 'x', error: { code: -32601, message: 'Task not found' } })) },
    { match: (u) => u.includes('/api/harness/callback/tools'), respond: () => res(401) },
  ]);
  const { results } = await testHarnessConnection(HERMES_REMOTE, { deps: { fetchImpl } });
  assert.deepEqual(
    results.map((r) => [r.probe, r.status]),
    [
      ['agentCard', 'ok'],
      ['auth', 'ok'],
      ['callback', 'ok'],
    ],
  );
  const authCall = calls.find((c) => c.init.method === 'POST');
  assert.ok(authCall, 'auth probe POSTs');
  assert.equal(authCall.init.headers?.Authorization, `Bearer ${SECRET}`);
  // Benign: tasks/get only, never message/send.
  const sent = JSON.parse(authCall.init.body!);
  assert.equal(sent.method, 'tasks/get');
  assert.doesNotMatch(authCall.init.body!, /message\/send/);
  // Token value never leaks into results.
  assert.doesNotMatch(JSON.stringify(results), new RegExp(SECRET));
});

test('hermes auth refusal: HTTP 401 and JSONRPC -32050 both fail the auth probe', async () => {
  const refused401 = makeFetch([
    { match: (u) => u.endsWith('/.well-known/agent.json'), respond: () => res(200, '{"name":"hermes"}') },
    { match: (u) => u === 'https://hermes.example.ts.net/', respond: () => res(401) },
    { match: (u) => u.includes('/api/harness/callback/tools'), respond: () => res(401) },
  ]);
  const a = await testHarnessConnection(HERMES_REMOTE, { deps: { fetchImpl: refused401.fetchImpl } });
  assert.deepEqual(a.results.map((r) => [r.probe, r.status]), [['agentCard', 'ok'], ['auth', 'fail'], ['callback', 'ok']]);

  const refused50 = makeFetch([
    { match: (u) => u.endsWith('/.well-known/agent.json'), respond: () => res(200, '{"name":"hermes"}') },
    { match: (u) => u === 'https://hermes.example.ts.net/', respond: () => res(200, JSON.stringify({ jsonrpc: '2.0', id: 'x', error: { code: -32050, message: 'unauthorized' } })) },
    { match: (u) => u.includes('/api/harness/callback/tools'), respond: () => res(401) },
  ]);
  const b = await testHarnessConnection(HERMES_REMOTE, { deps: { fetchImpl: refused50.fetchImpl } });
  const auth = b.results.find((r) => r.probe === 'auth')!;
  assert.equal(auth.status, 'fail');
  assert.match(auth.detail, /-32050/);
});

test('opencode remote: /skill 200 ok, 401 fail', async () => {
  const ok = makeFetch([
    { match: (u) => u.endsWith('/skill'), respond: () => res(200, '[]') },
    { match: (u) => u.includes('/api/harness/callback/tools'), respond: () => res(401) },
  ]);
  const a = await testHarnessConnection(OPENCODE_REMOTE, { deps: { fetchImpl: ok.fetchImpl } });
  assert.deepEqual(a.results.map((r) => [r.probe, r.status]), [['auth', 'ok'], ['callback', 'ok']]);
  const skillCall = ok.calls.find((c) => c.url.endsWith('/skill'))!;
  assert.equal(skillCall.init.headers?.Authorization, `Bearer ${SECRET}`);

  const denied = makeFetch([
    { match: (u) => u.endsWith('/skill'), respond: () => res(401) },
    { match: (u) => u.includes('/api/harness/callback/tools'), respond: () => res(401) },
  ]);
  const b = await testHarnessConnection(OPENCODE_REMOTE, { deps: { fetchImpl: denied.fetchImpl } });
  assert.equal(b.results.find((r) => r.probe === 'auth')!.status, 'fail');
});

test('command-only bind: executable probed via injected checker, operator command never fetched', async () => {
  const { fetchImpl, calls } = makeFetch([
    { match: (u) => u.includes('/api/harness/callback/tools'), respond: () => res(401) },
  ]);
  const seen: string[] = [];
  const { results } = await testHarnessConnection(HERMES_LOCAL_CMD, {
    deps: {
      fetchImpl,
      checkExecutable: async (exe) => {
        seen.push(exe);
        return true;
      },
    },
  });
  assert.deepEqual(seen, ['hermes'], 'only the first token of the command is checked');
  assert.deepEqual(
    results.map((r) => [r.probe, r.status]),
    [
      ['executable', 'ok'],
      ['callback', 'ok'],
    ],
  );
  // The only network call is the callback leg.
  assert.equal(calls.length, 1);
  assert.match(calls[0]!.url, /\/api\/harness\/callback\/tools$/);
});

test('command bind: missing executable fails the probe', async () => {
  const { fetchImpl } = makeFetch([{ match: (u) => u.includes('/api/harness/callback/tools'), respond: () => res(401) }]);
  const { results } = await testHarnessConnection(HERMES_LOCAL_CMD, {
    deps: { fetchImpl, checkExecutable: async () => false },
  });
  const exe = results.find((r) => r.probe === 'executable')!;
  assert.equal(exe.status, 'fail');
  assert.match(exe.detail, /'hermes' not found/);
});

test('invalid bind: single config fail, no probes run', async () => {
  const { fetchImpl, calls } = makeFetch([]);
  const { results } = await testHarnessConnection(
    { harness: 'hermes', mode: 'remote' /* no url/token */ },
    { deps: { fetchImpl } },
  );
  assert.equal(results.length, 1);
  assert.equal(results[0]!.probe, 'config');
  assert.equal(results[0]!.status, 'fail');
  assert.equal(calls.length, 0);
});

test('unknown harness kind: config fail without touching schemas or network', async () => {
  const { fetchImpl, calls } = makeFetch([]);
  const { results } = await testHarnessConnection({ harness: 'zephyr', mode: 'remote' }, { deps: { fetchImpl } });
  assert.deepEqual(results, [{ probe: 'config', status: 'fail', detail: 'Harness must be Hermes or OpenCode.' }]);
  assert.equal(calls.length, 0);
});

test('endpoint with credentials or non-http scheme is refused before any fetch', async () => {
  const { fetchImpl, calls } = makeFetch([]);
  const creds = await testHarnessConnection(
    { harness: 'hermes', mode: 'remote', harnessBaseUrl: 'https://user:pass@hermes.example.ts.net', apiToken: SECRET },
    { deps: { fetchImpl } },
  );
  const schemes = await testHarnessConnection(
    { harness: 'hermes', mode: 'local', localBaseUrl: 'ftp://127.0.0.1:9119' },
    { deps: { fetchImpl } },
  );
  assert.ok(creds.results.some((r) => r.probe === 'config' && r.status === 'fail'));
  assert.ok(schemes.results.some((r) => r.probe === 'config' && r.status === 'fail'));
  assert.equal(calls.length, 0, 'no request goes out to a credential-bearing or non-http URL');
});

test('network error on forward leg surfaces as unreachable fail, callback still probed', async () => {
  const { fetchImpl } = makeFetch([
    { match: (u) => u.endsWith('/.well-known/agent.json'), respond: () => { throw new Error('connect ECONNREFUSED 127.0.0.1:9119'); } },
    { match: (u) => u.includes('/api/harness/callback/tools'), respond: () => res(401) },
  ]);
  const { results } = await testHarnessConnection(
    { harness: 'hermes', mode: 'local', localBaseUrl: 'http://127.0.0.1:9119' },
    { deps: { fetchImpl } },
  );
  const card = results.find((r) => r.probe === 'agentCard')!;
  assert.equal(card.status, 'fail');
  assert.match(card.detail, /ECONNREFUSED/);
  assert.equal(results.find((r) => r.probe === 'callback')!.status, 'ok');
});

test('draft tokenOverride drives the auth probe and beats the stored token', async () => {
  const { fetchImpl, calls } = makeFetch([
    { match: (u) => u.endsWith('/.well-known/agent.json'), respond: () => res(200, '{"name":"h"}') },
    { match: (u) => u === 'https://hermes.example.ts.net/', respond: () => res(200, '{"jsonrpc":"2.0","id":"x","result":{}}') },
    { match: (u) => u.includes('/api/harness/callback/tools'), respond: () => res(401) },
  ]);
  const { results } = await testHarnessConnection(HERMES_REMOTE, {
    tokenOverride: 'drafttypedtoken0000000000',
    deps: { fetchImpl },
  });
  const authCall = calls.find((c) => c.init.method === 'POST')!;
  assert.equal(authCall.init.headers?.Authorization, 'Bearer drafttypedtoken0000000000');
  assert.doesNotMatch(JSON.stringify(results), /drafttypedtoken|sup3rs3cret/);
});
