'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const {randomBytes} = require('node:crypto');
const {pathToFileURL} = require('node:url');
const {createOrchestrationBridge, requestFleetStatus, projectFleetStatus, validateMcpEndpoint, readTokenFile} = require('../src/orchestration-bridge');
const {createReadOnlyStatusServer} = require('../scripts/orchestration-status');

function statusFixture() {
  return {
    observedAt: '2026-12-07T06:00:00.000Z', projectId: 'mjobs',
    source: {id: 'primary-api', available: true, port: 4921, sessionCount: 40, counts: {idle: 20, validating: 20}, campaignMode: 'RUNNING'},
    target: {available: true, version: '1.0-test', runtimeId: 'fixture-runtime'},
    pilot: {status: 'NOT_STARTED', executionQualified: false, migrationContinuityQualified: false, workers: []},
    ownership: {lifetimeWorkers: 0, ownership: [], operations: [], leaseExpiryTransfersOwnership: false},
    policy: {pilotLimit: 2, fullCutoverEnabled: false, noDispatchOnStart: true, model: 'gpt-6-luna', effort: 'medium', fast: false},
    migrationContinuity: {status: 'HOLD', reasons: ['Source dispatch exclusion is unqualified.', 'Native session adoption is unqualified.']}
  };
}

function request(server, pathname, {method = 'GET', headers = {}} = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({hostname: '127.0.0.1', port: server.address().port, path: pathname, method, headers}, response => {
      const parts = [];
      response.on('data', chunk => parts.push(chunk));
      response.on('end', () => resolve({status: response.statusCode, headers: response.headers, text: Buffer.concat(parts).toString('utf8')}));
    });
    req.on('error', reject);
    req.end();
  });
}
async function listen(server) { await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); }); }
async function close(server) { server.closeAllConnections?.(); await new Promise(resolve => server.close(resolve)); }

test('public projection omits raw secrets, goals, local paths and receipts', () => {
  const raw = statusFixture();
  raw.secret = 'NEVER_BROWSER_SECRET';
  raw.source.authorization = 'NEVER_BROWSER_SECRET';
  raw.ownership.operations.push({operationId: 'op', workerId: 'worker', kind: 'migration', status: 'HOLD', phase: 'PLANNED', error: {code: 'SOURCE_UNQUALIFIED', message: 'NEVER_BROWSER_SECRET'}, receipts: {password: 'NEVER_BROWSER_SECRET'}, goal: 'PRIVATE_GOAL', path: 'C:\\PRIVATE_PATH'});
  const result = projectFleetStatus(raw);
  assert.equal(result.ownership.heldOperations, 1);
  assert.equal(result.ownership.operations[0].errorCode, 'SOURCE_UNQUALIFIED');
  for (const forbidden of ['NEVER_BROWSER_SECRET', 'PRIVATE_GOAL', 'PRIVATE_PATH']) assert.equal(JSON.stringify(result).includes(forbidden), false);
  assert.equal(result.policy.readOnly, true);
});

test('unavailable source is unknown rather than zero sessions', () => {
  const raw = statusFixture();
  raw.source.available = false;
  raw.source.sessionCount = 0;
  raw.source.counts = {idle: 0};
  const result = projectFleetStatus(raw);
  assert.equal(result.source.available, false);
  assert.equal(result.source.sessionCount, null);
  assert.deepEqual(result.source.counts, {});
  assert.equal(result.target.available, true);
  raw.source.available = true;
  raw.source.sessionCount = null;
  assert.equal(projectFleetStatus(raw).source.sessionCount, null);
});

test('status reads coalesce and cache for twenty seconds without forced refresh', async () => {
  let time = 1000, calls = 0, reads = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const bridge = createOrchestrationBridge({
    tokenFile: 'test-only', now: () => time,
    readSecret: () => { reads++; return 'r'.repeat(64); },
    request: async options => { calls++; assert.equal(options.token, 'r'.repeat(64)); await gate; return statusFixture(); }
  });
  assert.equal(calls, 0);
  const first = bridge.status(), concurrent = bridge.status();
  release();
  assert.equal((await first).available, true);
  assert.equal((await concurrent).available, true);
  assert.equal(calls, 1);
  assert.equal(reads, 1);
  assert.equal((await bridge.status()).available, true);
  assert.equal(calls, 1);
  time += 20001;
  await bridge.status();
  assert.equal(calls, 2);
});

test('failed reads are cached and previous success is explicitly stale', async () => {
  let time = 1000, offline = false, calls = 0;
  const bridge = createOrchestrationBridge({
    now: () => time, readSecret: () => 'r'.repeat(64),
    request: async () => { calls++; if (offline) throw Error('Authorization: Bearer DO_NOT_LEAK'); return statusFixture(); }
  });
  assert.equal((await bridge.status()).available, true);
  time += 20001; offline = true;
  const failed = await bridge.status();
  assert.equal(failed.available, false);
  assert.equal(failed.lastKnown.stale, true);
  assert.equal(failed.lastKnown.source.sessionCount, 40);
  assert.equal(failed.error.code, 'BRIDGE_UNAVAILABLE');
  assert.equal(JSON.stringify(failed).includes('DO_NOT_LEAK'), false);
  await bridge.status();
  assert.equal(calls, 2);
});

test('missing credential is honest unavailable and causes no upstream request', async () => {
  let calls = 0;
  const bridge = createOrchestrationBridge({tokenFile: '', request: async () => { calls++; }});
  const result = await bridge.status();
  assert.equal(result.available, false);
  assert.equal(result.error.code, 'BRIDGE_READ_CREDENTIAL_UNCONFIGURED');
  assert.equal(calls, 0);
});

test('read credential must be external and endpoint cannot redirect to remote hosts', t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'mtech-hub-token-test-'));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  const secretFile = path.join(temporary, 'read.token');
  fs.writeFileSync(secretFile, 'a'.repeat(64), {mode: 0o600});
  assert.equal(readTokenFile(secretFile), 'a'.repeat(64));
  assert.throws(() => readTokenFile(path.join(__dirname, '..', 'package.json')), {code: 'BRIDGE_READ_CREDENTIAL_IN_REPOSITORY'});
  assert.equal(validateMcpEndpoint('http://127.0.0.1:4330/mcp').port, '4330');
  for (const value of ['https://remote.example/mcp', 'http://0.0.0.0:4330/mcp', 'http://user:password@127.0.0.1:4330/mcp', 'http://127.0.0.1:4330/other', 'http://127.0.0.1:4330/mcp?url=evil']) {
    assert.throws(() => validateMcpEndpoint(value), {code: 'BRIDGE_ENDPOINT_INVALID'});
  }
});

test('SDK path uses only get_fleet_status and keeps bearer on the server', async () => {
  const calls = [], raw = statusFixture();
  let options, closed = false;
  class Transport { constructor(url, config) { assert.equal(url.href, 'http://127.0.0.1:4330/mcp'); options = config; } }
  class Client {
    async connect() { calls.push('connect'); }
    async callTool(input) { calls.push(input); return {structuredContent: raw}; }
    async close() { closed = true; }
  }
  const result = await requestFleetStatus({endpoint: 'http://127.0.0.1:4330/mcp', token: 'r'.repeat(64), sdkLoader: async () => ({Client, StreamableHTTPClientTransport: Transport})});
  await Promise.resolve();
  assert.deepEqual(calls, ['connect', {name: 'get_fleet_status', arguments: {}}]);
  assert.equal(options.requestInit.headers.Authorization, 'Bearer ' + 'r'.repeat(64));
  assert.equal(result, raw);
  assert.equal(closed, true);
});

test('SDK connection deadline returns without waiting for an unresponsive upstream', async () => {
  let closed = false;
  class Transport {}
  class Client { connect() { return new Promise(() => {}); } close() { closed = true; } }
  const started = Date.now();
  await assert.rejects(requestFleetStatus({endpoint: 'http://127.0.0.1:4330/mcp', token: 'r'.repeat(64), timeoutMs: 60, sdkLoader: async () => ({Client, StreamableHTTPClientTransport: Transport})}), {code: 'BRIDGE_TIMEOUT'});
  assert.ok(Date.now() - started < 1500);
  await Promise.resolve();
  assert.equal(closed, true);
});

test('transport rejects arbitrary targets before passing any bearer to fetch', async () => {
  let fetches = 0;
  class Transport { constructor(_url, config) { this.config = config; } }
  class Client {
    async connect(transport) { await transport.config.fetch('http://remote.example/mcp', {method: 'POST'}); }
    close() {}
  }
  await assert.rejects(requestFleetStatus({
    endpoint: 'http://127.0.0.1:4330/mcp', token: 'r'.repeat(64),
    sdkLoader: async () => ({Client, StreamableHTTPClientTransport: Transport}),
    fetcher: async () => { fetches++; }
  }), {code: 'BRIDGE_TRANSPORT_REFUSED'});
  assert.equal(fetches, 0);
});

test('official MCP client reads authenticated fixture server without invoking mutations', async t => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'mtech-hub-mcp-test-'));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  const readTokenFile = path.join(temporary, 'read.token'), tokenFile = path.join(temporary, 'operate.token');
  const readToken = randomBytes(32).toString('hex');
  fs.writeFileSync(readTokenFile, readToken, {mode: 0o600});
  fs.writeFileSync(tokenFile, randomBytes(32).toString('hex'), {mode: 0o600});
  const {createHttpServer} = await import(pathToFileURL(path.join(__dirname, '..', 'packages', 'orchestration-bridge', 'src', 'mcp-server.mjs')).href);
  let reads = 0, mutations = 0;
  const server = createHttpServer({
    port: 0, readTokenFile, tokenFile,
    service: {getFleetStatus: async () => { reads++; return statusFixture(); }, startPilot: async () => { mutations++; }, migrateAgent: async () => { mutations++; }}
  });
  await listen(server);
  try {
    const bridge = createOrchestrationBridge({endpoint: 'http://127.0.0.1:' + server.address().port + '/mcp', tokenFile: readTokenFile});
    const result = await bridge.status();
    assert.equal(result.available, true, JSON.stringify(result));
    assert.equal(result.source.sessionCount, 40);
    assert.equal(reads, 1);
    assert.equal(mutations, 0);
    assert.equal(JSON.stringify(result).includes(readToken), false);
  } finally { await close(server); }
});

test('companion creation does not load the native controller or perform telemetry reads', () => {
  const controller = require.resolve('../packages/mjobs-controller/server.js');
  assert.equal(Boolean(require.cache[controller]), false);
  let calls = 0;
  const server = createReadOnlyStatusServer({bridge: {status: async () => { calls++; }}});
  assert.equal(calls, 0);
  assert.equal(Boolean(require.cache[controller]), false);
  assert.throws(() => server.listen(0, '0.0.0.0'), /loopback/);
});

test('companion serves GET only and enforces Host and Origin before reading telemetry', async () => {
  let calls = 0;
  const server = createReadOnlyStatusServer({port: 0, bridge: {status: async () => { calls++; return {available: true, ...projectFleetStatus(statusFixture())}; }}});
  await listen(server);
  try {
    const page = await request(server, '/');
    assert.equal(page.status, 200);
    assert.match(page.text, /Migration pilot/);
    assert.equal(calls, 0);
    const css = await request(server, '/orchestration.css');
    assert.equal(css.status, 200);
    assert.equal((await request(server, '/api/orchestration/status', {method: 'POST'})).status, 405);
    assert.equal((await request(server, '/api/orchestration/status', {headers: {host: 'attacker.example'}})).status, 403);
    assert.equal((await request(server, '/api/orchestration/status', {headers: {origin: 'http://attacker.example'}})).status, 403);
    assert.equal((await request(server, '/api/orchestration/status', {headers: {'sec-fetch-site': 'cross-site'}})).status, 403);
    assert.equal((await request(server, '/mcp', {method: 'POST'})).status, 405);
    assert.equal(calls, 0);
    assert.equal((await request(server, '/api/orchestration/status')).status, 200);
    assert.equal(calls, 1);
    assert.equal((await request(server, '/fleet/')).headers.location, 'http://127.0.0.1:4320/fleet/');
  } finally { await close(server); }
});

test('companion reports unavailable upstream with 503 instead of a healthy empty fleet', async () => {
  const server = createReadOnlyStatusServer({port: 0, bridge: {status: async () => ({available: false, error: {code: 'BRIDGE_UNAVAILABLE'}})}});
  await listen(server);
  try {
    const response = await request(server, '/api/orchestration/status');
    assert.equal(response.status, 503);
    assert.equal(JSON.parse(response.text).available, false);
  } finally { await close(server); }
});

test('staged Hub route stays behind remote Access authentication and rejects mutation', async () => {
  const {makeServer} = require('../src/server');
  let reads = 0;
  const server = makeServer({
    port: 4320, remote: {hostname: 'fleet.test'},
    verifyRemote: async assertion => { if (assertion !== 'fixture-owner') throw Error('denied'); },
    orchestration: {status: async () => { reads++; return {available: true, ...projectFleetStatus(statusFixture())}; }}
  });
  await listen(server);
  try {
    assert.equal((await request(server, '/api/orchestration/status', {headers: {host: 'fleet.test'}})).status, 403);
    assert.equal(reads, 0);
    const headers = {host: 'fleet.test', 'cf-access-jwt-assertion': 'fixture-owner'};
    assert.equal((await request(server, '/api/orchestration/status', {headers})).status, 200);
    assert.equal(reads, 1);
    assert.equal((await request(server, '/api/orchestration/status', {method: 'POST', headers})).status, 405);
    assert.equal((await request(server, '/api/orchestration/status', {headers: {...headers, origin: 'https://other.test'}})).status, 403);
    assert.equal(reads, 1);
    assert.equal((await request(server, '/orchestration/', {headers})).status, 200);
  } finally { await close(server); }
});


test('real PilotRunner shape reports stored isolated qualification and native settings', () => {
  const raw = statusFixture();
  raw.pilot = {
    status: 'QUALIFIED_ISOLATED', qualification: 'PASS', qualificationScope: 'ISOLATED_EXECUTION_ONLY',
    sourceMigrationQualified: false, updatedAt: '2026-12-07T05:59:00.000Z',
    workers: [
      {id: 'pilot-1', model: 'REQUESTED_NOT_EVIDENCE', effort: 'high', fast: true,
       observation: {checkedAt: '2026-12-07T05:58:00.000Z', dispatch: {state: 'completed'},
        evidence: {source: 'native-codex-databases-and-turn-context', observed: true, model: 'gpt-6-luna', effort: 'medium', fast: false, goal: 'PRIVATE_NATIVE_GOAL'}},
       stopConfirmed: true, release: {state: 'released'}, ownershipReleased: true},
      {id: 'pilot-2', observation: {checkedAt: '2026-12-07T05:58:10.000Z', dispatch: {worker: {state: 'completed'}},
        evidence: {source: 'native-codex-databases-and-turn-context', observed: true, model: 'gpt-6-luna', effort: 'medium', fast: false}},
       stopConfirmed: true}
    ]
  };
  raw.ownership = {lifetimeWorkers: 2, ownership: [{released: 1}, {released: 0}], operations: [
    {operationId: 'pilot-controller', kind: 'pilot-controller', status: 'QUALIFIED_ISOLATED', phase: 'WORKERS_STARTED'},
    {operationId: 'pilot-worker-1', kind: 'isolated-pilot', status: 'PILOT_RECORDED', phase: 'PILOT_RECORDED'}
  ], leaseExpiryTransfersOwnership: false};
  const result = projectFleetStatus(raw);
  assert.equal(result.pilot.executionQualified, true);
  assert.equal(result.pilot.migrationContinuityQualified, false);
  assert.equal(result.migrationContinuity.status, 'HOLD');
  assert.equal(result.pilot.workers[0].status, 'RELEASED');
  assert.equal(result.pilot.workers[1].status, 'STOPPED');
  assert.equal(result.pilot.workers[0].model, 'gpt-6-luna');
  assert.equal(result.pilot.workers[0].effort, 'medium');
  assert.equal(result.pilot.workers[0].fast, false);
  assert.equal(result.pilot.updatedAt, '2026-12-07T05:59:00.000Z');
  assert.equal(result.pilot.evidenceObservedAt, '2026-12-07T05:58:10.000Z');
  assert.notEqual(result.observedAt, result.pilot.evidenceObservedAt);
  assert.equal(result.ownership.activeClaims, 1);
  assert.equal(result.ownership.lifetimeWorkers, 2);
  assert.equal(result.ownership.heldOperations, 0);
  assert.equal(JSON.stringify(result).includes('PRIVATE_NATIVE_GOAL'), false);
  assert.equal(JSON.stringify(result).includes('REQUESTED_NOT_EVIDENCE'), false);
});

test('requested Fast off and top-level worker settings never substitute for native evidence', () => {
  const raw = statusFixture();
  raw.pilot = {status: 'HOLD', qualification: 'HOLD', qualificationScope: 'ISOLATED_EXECUTION_ONLY', workers: [
    {id: 'missing-native', model: 'gpt-6-luna', effort: 'medium', fast: false,
     observation: {checkedAt: '2026-12-07T05:58:00.000Z', evidence: {source: 'native-codex', observed: false, model: 'gpt-6-luna', effort: 'medium', fast: false}}},
    {id: 'actual-fast', observation: {checkedAt: '2026-12-07T05:58:10.000Z',
     evidence: {source: 'native-codex-databases-and-turn-context', observed: true, model: 'gpt-6-luna', effort: 'high', fast: true}}}
  ]};
  const result = projectFleetStatus(raw);
  assert.equal(result.policy.fast, false);
  assert.equal(result.pilot.executionQualified, false);
  assert.equal(result.pilot.workers[0].model, null);
  assert.equal(result.pilot.workers[0].effort, null);
  assert.equal(result.pilot.workers[0].fast, null);
  assert.equal(result.pilot.workers[1].effort, 'high');
  assert.equal(result.pilot.workers[1].fast, true);
});

test('stored execution pass survives isolated rollback without claiming source migration', () => {
  const raw = statusFixture();
  raw.pilot = {status: 'ROLLED_BACK', qualification: 'PASS', qualificationScope: 'ISOLATED_EXECUTION_ONLY', sourceMigrationQualified: false, updatedAt: '2026-12-07T05:59:00.000Z', workers: []};
  const result = projectFleetStatus(raw);
  assert.equal(result.pilot.status, 'ROLLED_BACK');
  assert.equal(result.pilot.executionQualified, true);
  assert.equal(result.pilot.migrationContinuityQualified, false);
});

test('detached launcher check-only does not create state or start a process', {skip: process.platform !== 'win32'}, async t => {
  const {promisify} = require('node:util');
  const execFile = promisify(require('node:child_process').execFile);
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'mtech-status-launcher-'));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  const credential = path.join(temporary, 'read.token');
  fs.writeFileSync(credential, 'a'.repeat(64), {mode: 0o600});
  const probe = http.createServer(); await listen(probe); const port = probe.address().port; await close(probe);
  const launcher = path.join(__dirname, '..', 'scripts', 'Start-Orchestration-Status.ps1');
  const {stdout} = await execFile('pwsh.exe', [
    '-NoProfile', '-NonInteractive', '-File', launcher, '-RepositoryRoot', path.join(__dirname, '..'),
    '-StateDirectory', temporary, '-ReadTokenFile', credential, '-Port', String(port),
    '-BridgePort', '4330', '-NodePath', process.execPath, '-CheckOnly'
  ], {windowsHide: true, timeout: 15000});
  const result = JSON.parse(stdout);
  assert.equal(result.action, 'would-start');
  assert.equal(result.pid, null);
  assert.equal(result.existingProcessesStopped, 0);
  assert.equal(result.nativeControllerImported, false);
  assert.equal(result.telemetryReadPerformed, false);
  assert.equal(fs.existsSync(path.join(temporary, 'status-companion')), false);
  assert.equal(stdout.includes('a'.repeat(64)), false);
});

test('detached launcher refuses an unrelated occupied port without stopping it', {skip: process.platform !== 'win32'}, async t => {
  const {promisify} = require('node:util');
  const execFile = promisify(require('node:child_process').execFile);
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'mtech-status-occupied-'));
  t.after(() => fs.rmSync(temporary, {recursive: true, force: true}));
  const credential = path.join(temporary, 'read.token');
  fs.writeFileSync(credential, 'b'.repeat(64), {mode: 0o600});
  const unrelated = http.createServer((_req, response) => response.end('unrelated service preserved'));
  await listen(unrelated);
  try {
    const launcher = path.join(__dirname, '..', 'scripts', 'Start-Orchestration-Status.ps1');
    await assert.rejects(execFile('pwsh.exe', [
      '-NoProfile', '-NonInteractive', '-File', launcher, '-RepositoryRoot', path.join(__dirname, '..'),
      '-StateDirectory', temporary, '-ReadTokenFile', credential, '-Port', String(unrelated.address().port),
      '-BridgePort', '4330', '-NodePath', process.execPath, '-CheckOnly'
    ], {windowsHide: true, timeout: 15000}), error => error.code === 1 && /another process|unexpected listener/.test(error.stderr));
    assert.equal((await request(unrelated, '/')).text, 'unrelated service preserved');
    assert.equal(fs.existsSync(path.join(temporary, 'status-companion')), false);
  } finally { await close(unrelated); }
});
