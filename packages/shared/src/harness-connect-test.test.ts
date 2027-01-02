import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildHarnessConnectTaskGetRequest,
  classifyAgentCardProbe,
  classifyCallbackProbe,
  classifyExecutableProbe,
  classifyHermesAuthProbe,
  classifyOpencodeProbe,
  classifyUnreachable,
  harnessBindHasHttp,
  harnessBindHttpOrigin,
} from './harness-connect-test';

const T = 'http://127.0.0.1:8642';

test('bind transport planning', () => {
  assert.equal(harnessBindHasHttp({ harness: 'hermes', mode: 'local', command: 'hermes' } as never), false);
  assert.equal(harnessBindHasHttp({ harness: 'hermes', mode: 'local', localBaseUrl: T } as never), true);
  assert.equal(harnessBindHttpOrigin({ harness: 'hermes', mode: 'local', command: 'hermes' } as never), null);
  assert.equal(harnessBindHttpOrigin({ harness: 'hermes', mode: 'local', localBaseUrl: T } as never), T);
  assert.equal(
    harnessBindHttpOrigin({ harness: 'opencode', mode: 'remote', harnessBaseUrl: 'https://oc.example', apiToken: 'x'.repeat(16) } as never),
    'https://oc.example',
  );
});

test('benign tasks/get never dispatches work', () => {
  const req = buildHarnessConnectTaskGetRequest('run_1');
  assert.equal(req.method, 'tasks/get');
  assert.equal(req.params.id, 'tourbillon-connect-test');
  assert.equal(req.id, 'run_1');
});

test('agent card probe classification', () => {
  assert.equal(classifyAgentCardProbe({ httpStatus: 200, card: { name: 'hermes' }, target: T }).status, 'ok');
  assert.equal(classifyAgentCardProbe({ httpStatus: 200, card: null, target: T }).status, 'warn');
  assert.equal(classifyAgentCardProbe({ httpStatus: 404, card: null, target: T }).status, 'warn');
  assert.equal(classifyAgentCardProbe({ httpStatus: 500, card: null, target: T }).status, 'fail');
});

test('hermes auth probe distinguishes refusal from admission', () => {
  assert.equal(classifyHermesAuthProbe({ httpStatus: 401, body: null, target: T }).status, 'fail');
  assert.equal(classifyHermesAuthProbe({ httpStatus: 403, body: null, target: T }).status, 'fail');
  assert.equal(
    classifyHermesAuthProbe({ httpStatus: 200, body: { jsonrpc: '2.0', id: 'x', error: { code: -32050, message: 'unauthorized' } }, target: T })
      .status,
    'fail',
  );
  // past the auth wall: any other JSONRPC error envelope
  assert.equal(
    classifyHermesAuthProbe({ httpStatus: 200, body: { jsonrpc: '2.0', id: 'x', error: { code: -32601, message: 'Task not found' } }, target: T })
      .status,
    'ok',
  );
  assert.equal(
    classifyHermesAuthProbe({ httpStatus: 200, body: { jsonrpc: '2.0', id: 'x', result: { id: 't' } }, target: T }).status,
    'ok',
  );
  assert.equal(classifyHermesAuthProbe({ httpStatus: 200, body: '<html>', target: T }).status, 'warn');
});

test('hermes auth failure details never contain the token', () => {
  const r = classifyHermesAuthProbe({ httpStatus: 401, body: null, target: T });
  assert.ok(!r.detail.includes('Bearer'));
});

test('opencode probe classification', () => {
  assert.equal(classifyOpencodeProbe({ httpStatus: 200, target: T }).status, 'ok');
  assert.equal(classifyOpencodeProbe({ httpStatus: 401, target: T }).status, 'fail');
  assert.equal(classifyOpencodeProbe({ httpStatus: 403, target: T }).status, 'fail');
  assert.equal(classifyOpencodeProbe({ httpStatus: 500, target: T }).status, 'warn');
});

test('executable probe checks presence only', () => {
  const ok = classifyExecutableProbe({ command: 'hermes run --in -', found: true });
  assert.equal(ok.status, 'ok');
  assert.ok(ok.detail.includes("'hermes'"));
  assert.equal(classifyExecutableProbe({ command: 'nope-cli run', found: false }).status, 'fail');
});

test('callback probe: 401 is the healthy answer', () => {
  assert.equal(classifyCallbackProbe({ httpStatus: 401, target: T }).status, 'ok');
  assert.equal(classifyCallbackProbe({ httpStatus: 404, target: T }).status, 'warn');
  assert.equal(classifyCallbackProbe({ httpStatus: 200, target: T }).status, 'warn');
  assert.equal(classifyCallbackProbe({ httpStatus: 503, target: T }).status, 'fail');
});

test('unreachable classification truncates reason', () => {
  const r = classifyUnreachable(new Error('x'.repeat(500)), T);
  assert.equal(r.status, 'fail');
  assert.ok(r.detail.length < 300);
});
