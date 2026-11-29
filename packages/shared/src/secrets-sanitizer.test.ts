import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  collectSecretValueEntries,
  redactAgentRuntimeSecrets,
  redactAgentSecretsDeep,
  scrubSecretValues,
  SECRET_VALUE_MIN_LENGTH,
} from './secrets-sanitizer';

const agent = {
  id: 'a1',
  runtimeConfig: {
    heartbeat: { enabled: true },
    secrets: { TEST_EMAIL: 'fixture@example.invalid', TEST_PASSWORD: 'Fixture-Passw0rd' },
    tavilyApiKey: 'tvly-fixture-key-000',
    mcpCredentials: { 'buffer-mcp': 'buffer-fixture-token' },
  },
};

describe('#100 secrets-sanitizer', () => {
  it('redactAgentRuntimeSecrets keeps key names only and does not mutate input', () => {
    const out = redactAgentRuntimeSecrets(agent);
    assert.deepEqual(out.runtimeConfig, {
      heartbeat: { enabled: true },
      secrets: { TEST_EMAIL: '[redacted]', TEST_PASSWORD: '[redacted]' },
      tavilyApiKey: '[redacted]',
      mcpCredentials: { 'buffer-mcp': '[redacted]' },
    });
    assert.equal(agent.runtimeConfig.secrets.TEST_PASSWORD, 'Fixture-Passw0rd');
  });

  it('redactAgentSecretsDeep finds runtimeConfig at any depth (lists, wrappers)', () => {
    const payload = { data: { agents: [agent] }, other: 'x' };
    const json = JSON.stringify(redactAgentSecretsDeep(payload));
    assert.ok(!json.includes('Fixture-Passw0rd'));
    assert.ok(!json.includes('fixture@example.invalid'));
    assert.ok(json.includes('TEST_PASSWORD'));
  });

  it('redactAgentSecretsDeep returns the same reference when nothing needs redaction', () => {
    const payload = { issues: [{ id: 'i1' }] };
    assert.equal(redactAgentSecretsDeep(payload), payload);
  });

  it('redacts adapterConfig credentials and hitly keys wherever they sit, without mutating input', () => {
    const row = {
      name: 'TestSuper',
      runtimeConfig: {
        heartbeat: { enabled: true },
        hitlyGate: { apiKey: 'hitly-fixture-key-0001', baseUrl: 'http://localhost:9' },
      },
      adapterConfig: {
        harness: 'hermes',
        mode: 'remote',
        apiToken: 'fixture-adapter-token-0001',
        headers: { Authorization: 'Bearer fixture-header-secret', Accept: 'application/json' },
      },
    };
    const out = redactAgentSecretsDeep(row);
    const json = JSON.stringify(out);
    assert.ok(!json.includes('hitly-fixture-key-0001'));
    assert.ok(!json.includes('fixture-adapter-token-0001'));
    assert.ok(!json.includes('fixture-header-secret'));
    assert.equal(out.adapterConfig.harness, 'hermes');
    assert.equal(out.adapterConfig.headers.Accept, 'application/json');
    assert.equal(out.runtimeConfig.hitlyGate.baseUrl, 'http://localhost:9');
    assert.equal(row.adapterConfig.apiToken, 'fixture-adapter-token-0001');
    const entries = collectSecretValueEntries(row);
    assert.ok(entries.some(([label, value]) => label === 'adapterConfig.apiToken' && value === 'fixture-adapter-token-0001'));
    assert.ok(entries.some(([label, value]) => label === 'runtimeConfig.hitlyGate.apiKey' && value === 'hitly-fixture-key-0001'));
  });

  it('redactAgentRuntimeSecrets redacts adapter credentials, sensitive headers, and hitlyGate.apiKey without mutating input', () => {
    const row = {
      name: 'RouteAgent',
      runtimeConfig: {
        heartbeat: { enabled: false },
        hitlyGate: { apiKey: 'rt-hitly-gate-key-88d2', baseUrl: 'http://hitly.fixture.invalid' },
      },
      adapterConfig: {
        harness: 'opencode',
        mode: 'local',
        apiToken: 'rt-adapter-token-7c2e91',
        apiKey: 'rt-adapter-apikey-4b81aa',
        sessionToken: 'rt-session-token-91e0c3',
        password: 'rt-scalar-password-55af',
        headers: {
          Authorization: 'Bearer rt-auth-header-aa19',
          'x-api-key': 'rt-x-api-key-header-c0de',
          Accept: 'application/json',
        },
      },
    };
    const out = redactAgentRuntimeSecrets(row);
    const json = JSON.stringify(out);
    for (const secret of [
      'rt-hitly-gate-key-88d2',
      'rt-adapter-token-7c2e91',
      'rt-adapter-apikey-4b81aa',
      'rt-session-token-91e0c3',
      'rt-scalar-password-55af',
      'Bearer rt-auth-header-aa19',
      'rt-x-api-key-header-c0de',
    ]) {
      assert.ok(!json.includes(secret), secret);
    }
    assert.equal(out.adapterConfig.harness, 'opencode');
    assert.equal(out.adapterConfig.mode, 'local');
    assert.equal(out.adapterConfig.apiToken, '[redacted]');
    assert.equal(out.adapterConfig.apiKey, '[redacted]');
    assert.equal(out.adapterConfig.sessionToken, '[redacted]');
    assert.equal(out.adapterConfig.password, '[redacted]');
    assert.deepEqual(out.adapterConfig.headers, {
      Authorization: '[redacted]',
      'x-api-key': '[redacted]',
      Accept: 'application/json',
    });
    assert.equal(out.runtimeConfig.hitlyGate.apiKey, '[redacted]');
    assert.equal(out.runtimeConfig.hitlyGate.baseUrl, 'http://hitly.fixture.invalid');
    assert.equal(out.runtimeConfig.heartbeat.enabled, false);
    assert.equal(row.adapterConfig.apiToken, 'rt-adapter-token-7c2e91');
    assert.equal(row.adapterConfig.apiKey, 'rt-adapter-apikey-4b81aa');
    assert.equal(row.adapterConfig.sessionToken, 'rt-session-token-91e0c3');
    assert.equal(row.adapterConfig.password, 'rt-scalar-password-55af');
    assert.equal(row.adapterConfig.headers.Authorization, 'Bearer rt-auth-header-aa19');
    assert.equal(row.adapterConfig.headers['x-api-key'], 'rt-x-api-key-header-c0de');
    assert.equal(row.runtimeConfig.hitlyGate.apiKey, 'rt-hitly-gate-key-88d2');
  });

  it('scrubSecretValues replaces known values with [REDACTED:<key>] and skips short values', () => {
    const entries = collectSecretValueEntries({ ...agent.runtimeConfig, secrets: { ...agent.runtimeConfig.secrets, PIN: '1234' } });
    assert.ok(entries.every(([, v]) => v.length >= SECRET_VALUE_MIN_LENGTH));
    const out = scrubSecretValues({ s: 'pw Fixture-Passw0rd pin 1234 key tvly-fixture-key-000' }, entries);
    assert.deepEqual(out, { s: 'pw [REDACTED:TEST_PASSWORD] pin 1234 key [REDACTED:tavilyApiKey]' });
  });
});
