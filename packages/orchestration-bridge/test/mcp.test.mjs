import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createHttpServer, MAX_REQUEST_BYTES } from '../src/mcp-server.mjs';
import { createTokenAuthorizer, redactToolResult } from '../src/auth.mjs';

function serviceFixture() {
  const calls = [];
  const service = {};
  for (const method of ['discoverOrchestrators', 'listProjects', 'listAgents', 'getFleetStatus', 'exportProject', 'planMigration', 'migrateAgent', 'verifyMigration', 'rollbackMigration', 'adoptWorktrees', 'startPilot', 'pilotStatus', 'verifyPilot', 'rollbackPilot']) {
    service[method] = async input => {
      calls.push({ method, input });
      return { status: 'ok', method, input };
    };
  }
  return { calls, service };
}

async function fixture(t) {
  const dir = mkdtempSync(path.join(tmpdir(), 'bridge-mcp-test-'));
  const token = randomBytes(32).toString('hex');
  const readToken = randomBytes(32).toString('hex');
  const tokenFile = path.join(dir, 'operate.token');
  const readTokenFile = path.join(dir, 'read.token');
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  writeFileSync(readTokenFile, `${readToken}\n`, { mode: 0o600 });
  const { service, calls } = serviceFixture();
  const server = createHttpServer({ service, port: 0, tokenFile, readTokenFile });
  server.listen();
  await once(server, 'listening');
  const port = server.address().port;
  t.after(async () => {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, tokenFile, readTokenFile, token, readToken, server, port, service, calls, url: `http://127.0.0.1:${port}/mcp` };
}

async function sdkClient(t, f, token = f.token, mode = 'auto') {
  const client = new Client({ name: 'bridge-test', version: '1.0.0' }, { versionNegotiation: { mode } });
  await client.connect(new StreamableHTTPClientTransport(new URL(f.url), {
    requestInit: { headers: { Authorization: `Bearer ${token}` } },
  }));
  t.after(() => client.close());
  return client;
}

function rawRequest(f, { headers = {}, body = '{}', method = 'POST', url = '/mcp' } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: f.port, path: url, method, headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${f.token}`,
      ...headers,
    } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, text, headers: res.headers }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

test('startup only binds loopback and never dispatches work', async t => {
  const f = await fixture(t);
  assert.equal(f.server.address().address, '127.0.0.1');
  assert.deepEqual(f.calls, []);
  assert.throws(() => f.server.listen(4444, '0.0.0.0'), /loopback/);
});

test('real modern SDK client discovers tools and calls a typed service method', async t => {
  const f = await fixture(t);
  const client = await sdkClient(t, f);
  assert.equal(client.getProtocolEra(), 'modern');
  const listed = await client.listTools();
  assert.equal(listed.tools.length, 14);
  assert.equal(listed.tools.find(tool => tool.name === 'export_project').annotations.readOnlyHint, false);
  assert.equal(listed.tools.find(tool => tool.name === 'get_fleet_status').annotations.readOnlyHint, true);
  assert.deepEqual(f.calls, []);
  const result = await client.callTool({ name: 'list_agents', arguments: { projectId: 'mjobs' } });
  assert.equal(result.structuredContent.method, 'listAgents');
  assert.deepEqual(f.calls, [{ method: 'listAgents', input: { projectId: 'mjobs' } }]);
});

test('real legacy SDK client also calls the official stateless transport', async t => {
  const f = await fixture(t);
  const client = await sdkClient(t, f, f.token, 'legacy');
  assert.equal(client.getProtocolEra(), 'legacy');
  const result = await client.callTool({ name: 'pilot_status', arguments: {} });
  assert.equal(result.structuredContent.method, 'pilotStatus');
});

test('read credentials do not list or execute mutation tools', async t => {
  const f = await fixture(t);
  const client = await sdkClient(t, f, f.readToken);
  const listed = await client.listTools();
  assert.equal(listed.tools.length, 5);
  assert.ok(listed.tools.every(tool => tool.annotations.readOnlyHint));
  const result = await client.callTool({ name: 'start_pilot', arguments: { operationId: 'attempt-1' } }).catch(error => ({ error }));
  assert.ok(result.error || result.isError);
  assert.deepEqual(f.calls, []);
});

test('scope is reauthenticated for every request, including legacy requests', async t => {
  const f = await fixture(t);
  for (const protocolVersion of ['2025-11-25', '2026-07-28']) {
    const result = await rawRequest(f, {
      headers: { Authorization: `Bearer ${f.readToken}`, 'MCP-Protocol-Version': protocolVersion },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'rollback_pilot', arguments: { operationId: 'p1' } } }),
    });
    assert.ok(!result.text.includes('"method":"rollbackPilot"'));
    assert.deepEqual(f.calls, []);
  }
});

test('missing, malformed, and wrong credentials are refused before service calls', async t => {
  const f = await fixture(t);
  for (const Authorization of ['', 'Basic abc', `Bearer ${randomBytes(32).toString('hex')}`]) {
    const response = await rawRequest(f, { headers: { Authorization } });
    assert.equal(response.status, 401);
    assert.equal(response.headers['www-authenticate'], 'Bearer realm="m-techlabs-orchestration"');
  }
  assert.deepEqual(f.calls, []);
});

test('invalid Host, Origin, and proxy headers are refused before authentication', async t => {
  const f = await fixture(t);
  for (const headers of [
    { Host: `attacker.test:${f.port}` },
    { Host: '127.0.0.1:1' },
    { Origin: 'https://attacker.test' },
    { Origin: 'null' },
    { Origin: `http://127.0.0.1:${f.port}/path` },
    { 'Sec-Fetch-Site': 'cross-site' },
    { 'X-Forwarded-Host': 'attacker.test' },
  ]) {
    const response = await rawRequest(f, { headers: { ...headers, Authorization: '' } });
    assert.equal(response.status, 403);
  }
  assert.deepEqual(f.calls, []);
});

test('request body limits and JSON/path/method gates do not invoke providers', async t => {
  const f = await fixture(t);
  assert.equal((await rawRequest(f, { body: 'a'.repeat(MAX_REQUEST_BYTES + 1) })).status, 413);
  assert.equal((await rawRequest(f, { headers: { 'Transfer-Encoding': 'chunked' }, body: 'a'.repeat(MAX_REQUEST_BYTES + 1) })).status, 413);
  assert.equal((await rawRequest(f, { headers: { 'Content-Type': 'text/plain' } })).status, 415);
  assert.equal((await rawRequest(f, { method: 'GET', body: '' })).status, 405);
  assert.equal((await rawRequest(f, { url: '/mcp?token=abc' })).status, 404);
  assert.deepEqual(f.calls, []);
});

test('real stdio SDK client uses OS-owned pipes and defaults to read scope', async t => {
  const moduleUrl = new URL('../src/mcp-server.mjs', import.meta.url).href;
  const script = `import { startStdio } from ${JSON.stringify(moduleUrl)}; startStdio({ service: { listProjects: async () => ({ projects: [] }) } });`;
  const client = new Client({ name: 'stdio-test', version: '1.0.0' }, { versionNegotiation: { mode: 'auto' } });
  const transport = new StdioClientTransport({ command: process.execPath, args: ['--input-type=module', '--eval', script], stderr: 'pipe' });
  t.after(() => client.close());
  await client.connect(transport);
  const result = await client.callTool({ name: 'list_projects', arguments: {} });
  assert.deepEqual(result.structuredContent, { projects: [] });
  assert.ok((await client.listTools()).tools.every(tool => tool.annotations.readOnlyHint));
});

test('typed tool schemas reject extra arguments, shell syntax, and more than two workers', async t => {
  const f = await fixture(t);
  const client = await sdkClient(t, f);
  for (const arguments_ of [
    { projectId: 'mjobs', workerIds: ['one', 'two', 'three'] },
    { projectId: 'mjobs', workerIds: ['one'], executable: 'cmd.exe' },
    { projectId: 'mjobs;Start-Process', workerIds: ['one'] },
  ]) {
    const result = await client.callTool({ name: 'plan_migration', arguments: arguments_ }).catch(error => ({ error }));
    assert.ok(result.error || result.isError);
  }
  assert.deepEqual(f.calls, []);
});

test('provider errors cannot expose command strings, credentials, or stack traces', async t => {
  const f = await fixture(t);
  f.service.getFleetStatus = async () => { throw Object.assign(new Error(`secret ${f.token} native-command-password`), { code: 'SOURCE_UNAVAILABLE' }); };
  const client = await sdkClient(t, f);
  const result = await client.callTool({ name: 'get_fleet_status', arguments: {} });
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.error.code, 'SOURCE_UNAVAILABLE');
  assert.ok(!JSON.stringify(result).includes(f.token));
  assert.ok(!JSON.stringify(result).includes('native-command-password'));
});

test('credential-shaped return fields and common token formats are redacted', async t => {
  const f = await fixture(t);
  f.service.getFleetStatus = async () => ({ authToken: 'sensitive', profile: { path: 'existing-profile', apiKey: 'sensitive' }, text: 'Bearer abc123' });
  const client = await sdkClient(t, f);
  const result = await client.callTool({ name: 'get_fleet_status', arguments: {} });
  assert.equal(result.structuredContent.authToken, '[REDACTED]');
  assert.equal(result.structuredContent.profile.path, 'existing-profile');
  assert.ok(!JSON.stringify(result).includes('sensitive'));
  assert.equal(redactToolResult('ghp_12345678901234567890'), '[REDACTED]');
});

test('weak, shared, or public credential files fail closed', async t => {
  const f = await fixture(t);
  writeFileSync(f.readTokenFile, f.token, { mode: 0o600 });
  assert.throws(() => createTokenAuthorizer(f), /differ/);
  writeFileSync(f.tokenFile, 'short');
  assert.throws(() => createTokenAuthorizer(f), /32 bytes/);
  writeFileSync(f.tokenFile, f.token);
  if (process.platform !== 'win32') {
    chmodSync(f.tokenFile, 0o644);
    assert.throws(() => createTokenAuthorizer(f), /private regular file/);
  }
});
