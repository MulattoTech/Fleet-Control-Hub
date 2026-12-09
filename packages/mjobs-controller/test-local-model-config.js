'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const dns = require('node:dns');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const vm = require('node:vm');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const local = require('./local-model-config');

const model = 'lmstudio/qwen-coder';
const ordinaryEndpoint = 'http://127.0.0.1:1234/v1';
function code(expected) { return error => error instanceof local.LocalModelError && error.code === expected; }
function ownedDirectory(t, diagnosticContext) {
  const temporaryRoot = os.tmpdir();
  const createdDirectory = fs.mkdtempSync(path.join(temporaryRoot, 'fleet-lmstudio-'));
  t.after(() => fs.rmSync(createdDirectory, { recursive: true, force: true }));
  // Give the strict validator the canonical name of this newly owned fixture.
  const directory = fs.realpathSync.native(createdDirectory);
  if (diagnosticContext) Object.assign(diagnosticContext, { temporaryRoot, directory });
  return directory;
}

// Test-only observation of the real calls made by one synchronous owned-fixture
// operation. It never performs a filesystem probe of its own or changes a result.
function runWithOwnedScopeDiagnostics(t, context, operation, options = {}) {
  const filesystem = options.filesystem || fs;
  const paths = options.paths || path;
  const platform = options.platform || process.platform;
  const emit = options.emit || (line => process.stderr.write(line));
  const prefix = 'FLEET_OWNED_SCOPE_DIAGNOSTIC ';
  const maxReportCodeUnits = 14000;
  const boundedText = (value, limit = 256) => {
    const text = String(value);
    return { value: text.slice(0, limit), codeUnits: text.length, truncated: text.length > limit };
  };
  const errorFields = error => {
    try { return { name: boundedText(error && error.name, 64), code: boundedText(error && error.code, 64) }; }
    catch { return { unavailable: true }; }
  };
  const directory = paths.resolve(context.directory);
  const root = paths.parse(directory).root;
  const locations = [root];
  for (const part of directory.slice(root.length).split(paths.sep)) locations.push(paths.join(locations.at(-1), part));
  const ancestors = new Set(locations);
  const observations = [];
  let firstFailure = null, lastStage = null, droppedObservations = 0, observationErrors = 0;
  const observe = (frame, reason) => {
    if (observations.length < 32) observations.push(frame);
    else droppedObservations++;
    if (reason && !firstFailure) firstFailure = { ...frame, reason };
  };
  const normalize = value => platform === 'win32' ? value.toLowerCase() : value;
  const originalLstat = filesystem.lstatSync;
  const originalNativeRealpath = filesystem.realpathSync.native;
  const installed = [];
  let result, originalError, failed = false;
  const restorationErrors = [];
  try {
    installed.push(t.mock.method(filesystem, 'lstatSync', function (...args) {
      const watched = typeof args[0] === 'string' && ancestors.has(args[0]);
      if (watched) lastStage = 'ancestor_lstat';
      let stat;
      try { stat = Reflect.apply(originalLstat, this, args); }
      catch (error) {
        if (watched) {
          try { observe({ stage: 'ancestor_lstat', location: boundedText(args[0]), outcome: 'throw', error: errorFields(error) }, 'lstat_threw'); }
          catch { observationErrors++; }
        }
        throw error;
      }
      if (watched) {
        try {
          // These are observations of the returned Stats object, not new I/O.
          const isDirectory = stat.isDirectory(), isSymbolicLink = stat.isSymbolicLink();
          const zeroInode = stat.ino === 0n;
          const frame = {
            stage: 'ancestor_lstat', location: boundedText(args[0]), outcome: 'return',
            bigintRequested: args[1] && args[1].bigint === true,
            isDirectory, isSymbolicLink, zeroInode,
            dev: boundedText(stat.dev, 64), ino: boundedText(stat.ino, 64), inodeType: typeof stat.ino
          };
          observe(frame, !isDirectory ? 'not_directory' : isSymbolicLink ? 'symbolic_link' : zeroInode ? 'zero_inode' : null);
        } catch { observationErrors++; }
      }
      return stat;
    }));
    installed.push(t.mock.method(filesystem.realpathSync, 'native', function (...args) {
      const watched = args[0] === directory;
      if (watched) lastStage = 'native_realpath';
      let value;
      try { value = Reflect.apply(originalNativeRealpath, this, args); }
      catch (error) {
        if (watched) {
          try { observe({ stage: 'native_realpath', location: boundedText(args[0]), outcome: 'throw', error: errorFields(error) }, 'realpath_threw'); }
          catch { observationErrors++; }
        }
        throw error;
      }
      if (watched) {
        try {
          const matchesResolvedDirectory = normalize(value) === normalize(directory);
          observe({ stage: 'native_realpath', location: boundedText(args[0]), outcome: 'return', value: boundedText(value), matchesResolvedDirectory }, matchesResolvedDirectory ? null : 'canonical_path_mismatch');
        } catch { observationErrors++; }
      }
      return value;
    }));
    result = operation();
  } catch (error) {
    failed = true;
    originalError = error;
  } finally {
    for (const mocked of installed.reverse()) {
      try { mocked.mock.restore(); }
      catch (error) { restorationErrors.push(error); }
    }
  }
  if (failed) {
    try {
      if (originalError && originalError.code === 'OUTPUT_SCOPE_INVALID') {
        let report = {
          schema: 'fleet-owned-directory-scope-diagnostic-v1',
          platform,
          context: { temporaryRoot: boundedText(context.temporaryRoot), directory: boundedText(context.directory), resolvedDirectory: boundedText(directory) },
          firstFailure,
          lastStage,
          observations,
          droppedObservations,
          observationErrors,
          restorationErrorCount: restorationErrors.length,
          originalError: errorFields(originalError),
          claim: 'Actual call results observed; original operation error is rethrown. No separate filesystem probe.'
        };
        let serialized = JSON.stringify(report);
        while (prefix.length + serialized.length + 1 > maxReportCodeUnits && report.observations.length) {
          report.observations.shift();
          report.droppedObservations++;
          serialized = JSON.stringify(report);
        }
        if (prefix.length + serialized.length + 1 > maxReportCodeUnits) {
          report = {
            schema: report.schema, reportTruncated: true,
            directory: boundedText(context.directory, 64),
            firstFailure: firstFailure && { stage: firstFailure.stage, reason: firstFailure.reason },
            lastStage, observationErrors, restorationErrorCount: restorationErrors.length,
            originalError: errorFields(originalError)
          };
          serialized = JSON.stringify(report);
        }
        emit(prefix + serialized + '\n');
      }
    } catch { /* Diagnostic emission must never replace the operation's error. */ }
    throw originalError;
  }
  if (restorationErrors.length) throw restorationErrors[0];
  return result;
}

async function fixture(t, respond) {
  const sockets = new Set(), requests = [];
  const server = http.createServer((request, response) => {
    requests.push({ method: request.method, url: request.url, headers: request.headers });
    respond(request, response);
  });
  server.on('connection', socket => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  });
  return { server, sockets, requests, endpoint: 'http://127.0.0.1:' + server.address().port + '/v1' };
}
function jsonResponse(response, data) {
  response.writeHead(200, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify({ data }));
}
function trackTransport(t) {
  const agents = [], requests = [];
  const Agent = http.Agent, request = http.request;
  t.mock.method(http, 'Agent', function ObservedAgent(options) {
    const instance = new Agent(options), destroy = instance.destroy;
    instance.observedOptions = options;
    instance.destroy = function () { this.wasDestroyed = true; return destroy.call(this); };
    agents.push(instance);
    return instance;
  });
  t.mock.method(http, 'request', function (...args) {
    const result = request.apply(this, args);
    requests.push(result);
    return result;
  });
  return {
    agents, requests,
    closed() {
      assert.ok(agents.length > 0);
      assert.ok(agents.every(agent => agent.wasDestroyed));
      assert.ok(requests.every(request => request.destroyed));
    }
  };
}
async function bounded(promise, timeout = 1500) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(Error('Owned fixture exceeded test bound')), timeout);
    })]);
  } finally { clearTimeout(timer); }
}
function capture() {
  let out = '', err = '';
  return {
    stdout: { write(value) { out += value; } },
    stderr: { write(value) { err += value; } },
    output: () => out, error: () => err
  };
}

test('only explicit canonical loopback endpoints are accepted', () => {
  assert.equal(local.validateEndpoint(ordinaryEndpoint + '/'), ordinaryEndpoint);
  assert.equal(local.validateEndpoint('http://[::1]:65535/v1'), 'http://[::1]:65535/v1');
  for (const address of [
    undefined, null, 7, '', 'https://127.0.0.1:1234/v1',
    'http://localhost:1234/v1', 'http://192.168.0.2:1234/v1',
    'http://example.invalid:1234/v1', 'http://127.1:1234/v1',
    'http://2130706433:1234/v1', 'http://0177.0.0.1:1234/v1',
    'http://127.0.0.2:1234/v1', 'http://[::ffff:127.0.0.1]:1234/v1',
    'http://127.0.0.1/v1', 'http://127.0.0.1:0/v1',
    'http://127.0.0.1:65536/v1', 'http://127.0.0.1:01234/v1',
    'http://user:pass@127.0.0.1:1234/v1', 'http://127.0.0.1:1234/v1/other',
    'http://127.0.0.1:1234/v1?query=x', 'http://127.0.0.1:1234/v1#x',
    'http://127.0.0.1:1234/%76%31', 'http://127.0.0.1:1234/v1//',
    'http://127.0.0.1:1234/v1\n', ' http://127.0.0.1:1234/v1',
    'http://127.0.0.1:1234\\v1', 'file:///etc/hosts',
    'http://[::1]:1234/v2'
  ]) assert.throws(() => local.validateEndpoint(address), code('ENDPOINT_INVALID'));
});

test('endpoint and deadline rejection precede transport construction', async t => {
  t.mock.method(http, 'Agent', function () { assert.fail('transport created before validation'); });
  await assert.rejects(local.modelsSnapshot('http://localhost:1234/v1'), code('ENDPOINT_INVALID'));
  for (const timeoutMs of [0, -1, 5001, Infinity, NaN, 1.5, '20']) {
    await assert.rejects(local.modelsSnapshot(ordinaryEndpoint, { timeoutMs }), code('TIMEOUT_INVALID'));
  }
});

test('model namespace, whitespace, length and control contracts are preserved', () => {
  assert.equal(local.rawModelId(model), 'qwen-coder');
  assert.equal(local.rawModelId('lmstudio/vendor/model'), 'vendor/model');
  assert.equal(local.rawModelId('lmstudio/' + 'a'.repeat(180)).length, 180);
  for (const value of [
    null, '', 'ollama/qwen', 'LMSTUDIO/qwen', 'lmstudio/', 'lmstudio/ a',
    'lmstudio/a ', 'lmstudio/a\nb', 'lmstudio/a\u007fb', 'lmstudio/a\u0085b',
    'lmstudio/' + 'a'.repeat(181), 'lmstudio/has{brace', 'lmstudio/has}brace',
    'lmstudio/{env:FIXTURE_ONLY}', 'lmstudio/{file:fixture-only.txt}'
  ]) assert.throws(() => local.rawModelId(value), code('MODEL_INVALID'));
});

test('explicit version serializers preserve the historical shape and current dialect', () => {
  const one = JSON.parse(local.serializeConfig(ordinaryEndpoint, model, 'v1'));
  const two = JSON.parse(local.serializeConfig(ordinaryEndpoint, model, 'v2'));
  assert.deepEqual(one, {
    $schema: 'https://opencode.ai/config.json',
    provider: { lmstudio: {
      name: 'LM Studio local', npm: '@ai-sdk/openai-compatible',
      options: { baseURL: ordinaryEndpoint },
      models: { 'qwen-coder': { name: 'qwen-coder' } }
    } }
  });
  assert.deepEqual(two, {
    $schema: 'https://opencode.ai/config.json',
    providers: { lmstudio: {
      name: 'LM Studio local', package: '@opencode/ai/providers/openai-compatible',
      settings: { baseURL: ordinaryEndpoint },
      models: { 'qwen-coder': { name: 'qwen-coder' } }
    } }
  });
  assert.throws(() => local.serializeConfig(ordinaryEndpoint, model), code('FORMAT_INVALID'));
  assert.throws(() => local.serializeConfig(ordinaryEndpoint, model, 'latest'), code('FORMAT_INVALID'));
  assert.equal(local.serializeConfig(ordinaryEndpoint, model, 'v1').endsWith('\n'), true);
  const unusual = JSON.parse(local.serializeConfig(ordinaryEndpoint, 'lmstudio/__proto__', 'v2'));
  assert.equal(Object.hasOwn(unusual.providers.lmstudio.models, '__proto__'), true);
  assert.equal(Object.hasOwn(one, 'model'), false);
  assert.equal(Object.hasOwn(two, 'model'), false);
  for (const format of ['v1', 'v2']) {
    for (const raw of ['{env:FIXTURE_ONLY}', '{file:fixture-only.txt}', 'model{', 'model}']) {
      assert.throws(() => local.serializeConfig(ordinaryEndpoint, 'lmstudio/' + raw, format), code('MODEL_INVALID'));
    }
  }
});

test('module import and CLI help have no network, filesystem-write or timer effects', async t => {
  const source = fs.readFileSync(path.join(__dirname, 'local-model-config.js'), 'utf8');
  const exported = { exports: {} };
  const forbidden = () => assert.fail('import performed an operation');
  function safeRequire(name) {
    assert.ok(name.startsWith('node:'));
    if (name === 'node:http') return { Agent: forbidden, request: forbidden };
    if (name === 'node:fs') return new Proxy({}, { get: forbidden });
    return require(name);
  }
  vm.runInNewContext(source, {
    module: exported, require: safeRequire, setTimeout: forbidden, clearTimeout: forbidden,
    process: new Proxy({}, { get: forbidden })
  }, { filename: 'local-model-config-import-only.js', timeout: 1000 });
  assert.equal(typeof exported.exports.prepareConfig, 'function');
  t.mock.method(http, 'Agent', forbidden);
  const io = capture();
  assert.equal(await local.runCli(['--help'], io), 0);
  assert.match(io.output(), /--opencode-format v1\|v2/);
  assert.equal(io.error(), '');
});

test('inventory filters invalid entries and duplicates without disclosing other fields', async t => {
  const transport = trackTransport(t);
  const f = await fixture(t, (_request, response) => jsonResponse(response, [
    { id: 'qwen-coder', token: 'upstream-only-marker' }, { id: 'mini' },
    { id: 'qwen-coder' }, { bad: 'missing' }, null, ['not-a-row'], { id: ' bad' },
    { id: 'control\nid' }, { id: '' }, { id: 42 }, { id: 'x'.repeat(181) },
    { id: '{env:FIXTURE_ONLY}' }, { id: '{file:fixture-only.txt}' },
    { id: 'model{' }, { id: 'model}' }
  ]));
  const result = await local.modelsSnapshot(f.endpoint);
  assert.equal(result.available, true);
  assert.deepEqual(result.models, [{ id: 'qwen-coder' }, { id: 'mini' }]);
  assert.equal(result.count, 2);
  assert.equal(result.truncated, false);
  assert.equal(JSON.stringify(result).includes('upstream-only-marker'), false);
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0].method, 'GET');
  assert.equal(f.requests[0].url, '/v1/models');
  assert.equal(f.requests[0].headers.authorization, undefined);
  transport.closed();
});

test('exposed inventory is capped while total unique validated count is retained', async t => {
  const f = await fixture(t, (_request, response) => jsonResponse(response,
    Array.from({ length: 101 }, (_, index) => ({ id: 'model-' + index }))));
  const result = await local.modelsSnapshot(f.endpoint);
  assert.equal(result.available, true);
  assert.equal(result.models.length, 100);
  assert.equal(result.models.at(-1).id, 'model-99');
  assert.equal(result.count, 101);
  assert.equal(result.truncated, true);
});

test('an exact-limit response succeeds and oversized declared bodies are rejected', async t => {
  const body = JSON.stringify({ data: [{ id: 'qwen-coder' }] });
  const f = await fixture(t, (_request, response) => {
    response.end(body + ' '.repeat(local.MAX_RESPONSE_BYTES - Buffer.byteLength(body)));
  });
  assert.equal((await local.modelsSnapshot(f.endpoint)).available, true);
  const large = await fixture(t, (_request, response) => {
    response.writeHead(200, { 'Content-Length': String(local.MAX_RESPONSE_BYTES + 1) });
    response.flushHeaders();
  });
  const result = await local.modelsSnapshot(large.endpoint);
  assert.equal(result.error.code, 'INVENTORY_TOO_LARGE');
  assert.equal(result.models.length, 0);
});

test('chunked oversized bodies and oversized headers fail closed', async t => {
  const transport = trackTransport(t);
  const f = await fixture(t, (_request, response) => {
    response.write(Buffer.alloc(local.MAX_RESPONSE_BYTES + 1, 32));
    response.end();
  });
  assert.equal((await local.modelsSnapshot(f.endpoint)).error.code, 'INVENTORY_TOO_LARGE');
  const headers = await fixture(t, (_request, response) => {
    response.writeHead(200, { 'X-Synthetic-Padding': 'x'.repeat(9000) });
    response.end('{"data":[]}');
  });
  assert.equal((await local.modelsSnapshot(headers.endpoint)).available, false);
  transport.closed();
});

test('invalid JSON, invalid UTF-8 and malformed model containers are sanitized', async t => {
  for (const bytes of [
    Buffer.from('upstream-marker-not-json'), Buffer.from([0xff]),
    Buffer.from('null'), Buffer.from('[]'), Buffer.from('{"data":null}'),
    Buffer.from('{"data":{"id":"qwen"}}')
  ]) {
    const f = await fixture(t, (_request, response) => response.end(bytes));
    const result = await local.modelsSnapshot(f.endpoint);
    assert.equal(result.error.code, 'INVENTORY_INVALID');
    assert.equal(JSON.stringify(result).includes('upstream-marker'), false);
  }
});

test('redirects and non-200 responses never query their advertised destinations', async t => {
  const transport = trackTransport(t);
  const target = await fixture(t, (_request, response) => jsonResponse(response, [{ id: 'qwen-coder' }]));
  for (const status of [301, 302, 307, 401, 500]) {
    const f = await fixture(t, (_request, response) => {
      response.writeHead(status, { Location: target.endpoint + '/models' });
      response.end('upstream-sensitive-marker');
    });
    const result = await local.modelsSnapshot(f.endpoint);
    assert.equal(result.error.code, 'INVENTORY_HTTP');
    assert.equal(JSON.stringify(result).includes('upstream-sensitive-marker'), false);
    assert.equal(f.requests.length, 1);
  }
  assert.equal(target.requests.length, 0);
  transport.closed();
});

test('a dedicated no-proxy agent bypasses the ambient agent without DNS', async t => {
  const f = await fixture(t, (_request, response) => jsonResponse(response, [{ id: 'qwen-coder' }]));
  const proxy = await fixture(t, (_request, response) => {
    response.writeHead(502); response.end();
  });
  const prior = http.globalAgent;
  const ambient = new http.Agent({ keepAlive: false, proxyEnv: {
    HTTP_PROXY: proxy.endpoint.replace('/v1', ''), NO_PROXY: ''
  } });
  http.globalAgent = ambient;
  t.after(() => { http.globalAgent = prior; ambient.destroy(); });
  t.mock.method(dns, 'lookup', () => assert.fail('literal endpoint attempted DNS'));
  const transport = trackTransport(t);
  assert.equal((await local.modelsSnapshot(f.endpoint)).available, true);
  assert.equal(proxy.requests.length, 0);
  assert.equal(f.requests.length, 1);
  assert.equal(transport.agents.length, 1);
  assert.deepEqual(transport.agents[0].observedOptions.proxyEnv, {});
  assert.notEqual(transport.agents[0], ambient);
  transport.closed();
});

test('transport setup failure is sanitized and destroys its owned agent', async t => {
  const transport = trackTransport(t);
  t.mock.method(http, 'request', () => { throw Error('secret.invalid/token=synthetic-private-marker'); });
  const result = await local.modelsSnapshot(ordinaryEndpoint);
  assert.equal(result.error.code, 'INVENTORY_UNAVAILABLE');
  assert.equal(JSON.stringify(result).includes('secret.invalid'), false);
  assert.equal(JSON.stringify(result).includes('synthetic-private-marker'), false);
  transport.closed();
});

test('one absolute deadline covers missing headers and continuing body progress', async t => {
  const transport = trackTransport(t);
  const headers = await fixture(t, () => {});
  assert.equal((await bounded(local.modelsSnapshot(headers.endpoint, { timeoutMs: 60 }))).error.code, 'INVENTORY_TIMEOUT');
  let chunks = 0;
  const body = await fixture(t, (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.write('{"data":[');
    const interval = setInterval(() => { chunks++; response.write(' '); }, 8);
    response.once('close', () => clearInterval(interval));
  });
  const started = performance.now();
  const result = await bounded(local.modelsSnapshot(body.endpoint, { timeoutMs: 120 }));
  assert.equal(result.error.code, 'INVENTORY_TIMEOUT');
  assert.ok(chunks >= 2, 'fixture supplied continuing body progress');
  assert.ok(performance.now() - started < 1500);
  transport.closed();
});

test('aborted bodies and unexpected content encodings close the request', async t => {
  const transport = trackTransport(t);
  const aborted = await fixture(t, (_request, response) => {
    response.writeHead(200, { 'Content-Length': '1000' });
    response.write('{"data":[');
    setImmediate(() => response.destroy());
  });
  assert.equal((await local.modelsSnapshot(aborted.endpoint)).available, false);
  const compressed = await fixture(t, (_request, response) => {
    response.writeHead(200, { 'Content-Encoding': 'gzip' });
    response.end('not-gzip');
  });
  assert.equal((await local.modelsSnapshot(compressed.endpoint)).error.code, 'INVENTORY_INVALID');
  transport.closed();
});

test('scoped config creation is deterministic and identical reuse preserves mtime', t => {
  const diagnosticContext = {};
  const directory = ownedDirectory(t, diagnosticContext);
  const first = runWithOwnedScopeDiagnostics(t, diagnosticContext,
    () => local.createScopedConfig(directory, ordinaryEndpoint, model, 'v1'));
  const before = fs.statSync(first.file, { bigint: true });
  const second = local.createScopedConfig(directory, ordinaryEndpoint, model, 'v1');
  const bytes = fs.readFileSync(first.file);
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(first.file, path.join(directory, 'opencode-lmstudio.v1.json'));
  assert.equal(second.file, first.file);
  assert.equal(fs.statSync(first.file, { bigint: true }).mtimeNs, before.mtimeNs);
  assert.equal(fs.statSync(first.file).nlink, 1);
  assert.equal(first.sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
  assert.equal(bytes.toString(), local.serializeConfig(ordinaryEndpoint, model, 'v1'));
  assert.deepEqual(fs.readdirSync(directory), ['opencode-lmstudio.v1.json']);
});

test('different existing files and directory destinations remain unchanged', t => {
  for (const kind of ['file', 'directory']) {
    const directory = ownedDirectory(t);
    const destination = path.join(directory, 'opencode-lmstudio.v2.json');
    if (kind === 'file') fs.writeFileSync(destination, 'keep-owned-marker');
    else fs.mkdirSync(destination);
    assert.throws(() => local.createScopedConfig(directory, ordinaryEndpoint, model, 'v2'), code('OUTPUT_CONFLICT'));
    if (kind === 'file') assert.equal(fs.readFileSync(destination, 'utf8'), 'keep-owned-marker');
    else assert.equal(fs.statSync(destination).isDirectory(), true);
    assert.deepEqual(fs.readdirSync(directory), ['opencode-lmstudio.v2.json']);
  }
});

test('hardlinked config files are refused even when their bytes match', t => {
  const directory = ownedDirectory(t);
  const destination = path.join(directory, 'opencode-lmstudio.v1.json');
  const unrelated = path.join(directory, 'owned-alias.txt');
  const contents = local.serializeConfig(ordinaryEndpoint, model, 'v1');
  fs.writeFileSync(unrelated, contents);
  fs.linkSync(unrelated, destination);
  assert.throws(() => local.createScopedConfig(directory, ordinaryEndpoint, model, 'v1'), code('OUTPUT_CONFLICT'));
  assert.equal(fs.readFileSync(unrelated, 'utf8'), contents);
  assert.equal(fs.statSync(destination).nlink, 2);
});

test('redirected output directories are refused using owned link fixtures', t => {
  const directory = ownedDirectory(t), target = path.join(directory, 'target'), link = path.join(directory, 'link');
  fs.mkdirSync(target);
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(() => local.createScopedConfig(link, ordinaryEndpoint, model, 'v2'), code('OUTPUT_SCOPE_INVALID'));
  assert.deepEqual(fs.readdirSync(target), []);
});

test('UNC, device, ADS and traversal arguments fail before filesystem access', t => {
  t.mock.method(fs, 'lstatSync', () => assert.fail('invalid local path reached filesystem'));
  for (const directory of [
    '', '.', '..', 'relative-path', '\\\\server\\share\\out', '//server/share/out',
    '\\\\?\\C:\\out', '\\\\.\\pipe\\out', 'C:\\out:stream',
    'C:\\out\\NUL', 'C:\\out\\..\\other', '/tmp/../other', '/tmp/config:stream',
    '\u0000/invalid'
  ]) assert.throws(() => local.createScopedConfig(directory, ordinaryEndpoint, model, 'v1'), code('OUTPUT_SCOPE_INVALID'));
});

test('failed atomic publication removes only its own temporary file', t => {
  const directory = ownedDirectory(t), marker = path.join(directory, '.lmstudio-config-unrelated.tmp');
  fs.writeFileSync(marker, 'keep-owned-marker');
  t.mock.method(fs, 'linkSync', () => { const error = Error('synthetic failure'); error.code = 'EPERM'; throw error; });
  assert.throws(() => local.createScopedConfig(directory, ordinaryEndpoint, model, 'v1'), code('OUTPUT_WRITE_FAILED'));
  assert.equal(fs.readFileSync(marker, 'utf8'), 'keep-owned-marker');
  assert.deepEqual(fs.readdirSync(directory), ['.lmstudio-config-unrelated.tmp']);
});

test('create-only publication refuses a conflicting destination appearing at the link step', t => {
  const directory = ownedDirectory(t);
  const link = fs.linkSync;
  t.mock.method(fs, 'linkSync', (temporary, destination) => {
    fs.writeFileSync(destination, 'concurrent-owned-marker', { flag: 'wx' });
    return link(temporary, destination);
  });
  assert.throws(() => local.createScopedConfig(directory, ordinaryEndpoint, model, 'v1'), code('OUTPUT_CONFLICT'));
  assert.equal(fs.readFileSync(path.join(directory, 'opencode-lmstudio.v1.json'), 'utf8'), 'concurrent-owned-marker');
  assert.deepEqual(fs.readdirSync(directory), ['opencode-lmstudio.v1.json']);
});

test('an identical destination appearing at publication is reused without overwrite', t => {
  const directory = ownedDirectory(t), contents = local.serializeConfig(ordinaryEndpoint, model, 'v1');
  const link = fs.linkSync;
  let before;
  t.mock.method(fs, 'linkSync', (temporary, destination) => {
    fs.writeFileSync(destination, contents, { flag: 'wx' });
    before = fs.statSync(destination, { bigint: true }).mtimeNs;
    return link(temporary, destination);
  });
  const result = local.createScopedConfig(directory, ordinaryEndpoint, model, 'v1');
  assert.equal(result.created, false);
  assert.equal(fs.statSync(result.file, { bigint: true }).mtimeNs, before);
  assert.deepEqual(fs.readdirSync(directory), ['opencode-lmstudio.v1.json']);
});

test('prepare requires fresh served-model admission before creating a config', async t => {
  for (const available of [false, true]) {
    const directory = ownedDirectory(t);
    const f = await fixture(t, (_request, response) => {
      if (available) jsonResponse(response, [{ id: 'wrong-model' }]);
      else { response.writeHead(503); response.end('unavailable-owned-marker'); }
    });
    await assert.rejects(local.prepareConfig({
      endpoint: f.endpoint, model, format: 'v1', outputDirectory: directory
    }), code(available ? 'MODEL_NOT_SERVED' : 'INVENTORY_HTTP'));
    assert.deepEqual(fs.readdirSync(directory), []);
  }
});

test('a model beyond the exposed bound is not admitted for configuration', async t => {
  const directory = ownedDirectory(t);
  const f = await fixture(t, (_request, response) => jsonResponse(response,
    [...Array.from({ length: 100 }, (_, index) => ({ id: 'other-' + index })), { id: 'qwen-coder' }]));
  await assert.rejects(local.prepareConfig({
    endpoint: f.endpoint, model, format: 'v2', outputDirectory: directory
  }), code('MODEL_NOT_SERVED'));
  assert.deepEqual(fs.readdirSync(directory), []);
});

test('output identity changes during inventory prevent config publication', async t => {
  const root = ownedDirectory(t), output = path.join(root, 'output'), moved = path.join(root, 'moved');
  fs.mkdirSync(output);
  const f = await fixture(t, (_request, response) => {
    fs.renameSync(output, moved);
    fs.mkdirSync(output);
    jsonResponse(response, [{ id: 'qwen-coder' }]);
  });
  await assert.rejects(local.prepareConfig({
    endpoint: f.endpoint, model, format: 'v2', outputDirectory: output
  }), code('OUTPUT_SCOPE_CHANGED'));
  assert.deepEqual(fs.readdirSync(output), []);
  assert.deepEqual(fs.readdirSync(moved), []);
});

test('invalid preparation arguments and existing conflicts do not query inventory', async t => {
  const directory = ownedDirectory(t);
  const f = await fixture(t, (_request, response) => jsonResponse(response, [{ id: 'qwen-coder' }]));
  for (const values of [
    { model: 'ollama/qwen' }, { format: undefined }, { outputDirectory: '\\\\server\\share\\out' }
  ]) {
    await assert.rejects(local.prepareConfig({
      endpoint: f.endpoint, model, format: 'v1', outputDirectory: directory, ...values
    }));
  }
  fs.writeFileSync(path.join(directory, 'opencode-lmstudio.v1.json'), 'keep-owned-marker');
  await assert.rejects(local.prepareConfig({
    endpoint: f.endpoint, model, format: 'v1', outputDirectory: directory
  }), code('OUTPUT_CONFLICT'));
  assert.equal(f.requests.length, 0);
});

test('CLI preparation connects the parser, inventory admission and each explicit format', async t => {
  for (const format of ['v1', 'v2']) {
    const directory = ownedDirectory(t);
    const f = await fixture(t, (_request, response) => jsonResponse(response, [{ id: 'qwen-coder' }]));
    const io = capture();
    const exit = await local.runCli([
      'prepare', '--endpoint', f.endpoint, '--model', model,
      '--opencode-format', format, '--output-directory', directory
    ], io);
    assert.equal(exit, 0);
    assert.equal(io.error(), '');
    const result = JSON.parse(io.output());
    assert.equal(result.created, true);
    assert.equal(result.format, format);
    assert.equal(result.model, model);
    assert.equal(result.inferencePerformed, false);
    assert.equal(result.processesStarted, 0);
    assert.equal(f.requests.length, 1);
    assert.equal(fs.readFileSync(result.file, 'utf8'), local.serializeConfig(f.endpoint, model, format));
    assert.equal(path.basename(result.file), 'opencode-lmstudio.' + format + '.json');
  }
});

test('CLI inventory is explicit and parser errors are sanitized without transport', async t => {
  const f = await fixture(t, (_request, response) => jsonResponse(response, [{ id: 'qwen-coder' }]));
  const inventory = capture();
  assert.equal(await local.runCli(['models', '--endpoint', f.endpoint], inventory), 0);
  assert.equal(JSON.parse(inventory.output()).available, true);
  t.mock.method(http, 'Agent', () => assert.fail('invalid arguments created a transport'));
  for (const argv of [
    [], ['automatic'], ['models'], ['models', '--endpoint', ordinaryEndpoint, '--endpoint', ordinaryEndpoint],
    ['prepare', '--endpoint', ordinaryEndpoint, '--model', model, '--output-directory', 'owned-missing-format'],
    ['models', '--endpoint', ordinaryEndpoint, '--api-key', 'private-argument-marker'],
    ['models', '--endpoint', '--help']
  ]) {
    const io = capture();
    assert.equal(await local.runCli(argv, io), 2);
    assert.equal(JSON.parse(io.error()).error.code, 'ARGUMENTS_INVALID');
    assert.equal(io.output(), '');
    assert.equal(io.error().includes('private-argument-marker'), false);
  }
});

test('CLI served-model and output failures remain nonzero and leave existing data intact', async t => {
  const directory = ownedDirectory(t);
  const f = await fixture(t, (_request, response) => jsonResponse(response, []));
  const argv = [
    'prepare', '--endpoint', f.endpoint, '--model', model,
    '--opencode-format', 'v2', '--output-directory', directory
  ];
  const missing = capture();
  assert.equal(await local.runCli(argv, missing), 1);
  assert.equal(JSON.parse(missing.error()).error.code, 'MODEL_NOT_SERVED');
  assert.deepEqual(fs.readdirSync(directory), []);
  const destination = path.join(directory, 'opencode-lmstudio.v2.json');
  fs.writeFileSync(destination, 'keep-private-output-marker');
  const conflict = capture();
  assert.equal(await local.runCli(argv, conflict), 1);
  assert.equal(JSON.parse(conflict.error()).error.code, 'OUTPUT_CONFLICT');
  assert.equal(conflict.error().includes('keep-private-output-marker'), false);
  assert.equal(fs.readFileSync(destination, 'utf8'), 'keep-private-output-marker');
});

test('CLI preparation refuses substitution delimiters before transport or output', async t => {
  const directory = ownedDirectory(t);
  const f = await fixture(t, (_request, response) => jsonResponse(response, []));
  t.mock.method(http, 'Agent', () => assert.fail('nonliteral model reached transport'));
  for (const format of ['v1', 'v2']) {
    for (const raw of ['{env:FIXTURE_ONLY}', '{file:fixture-only.txt}', 'model{', 'model}']) {
      const io = capture();
      const result = await local.runCli([
        'prepare', '--endpoint', f.endpoint, '--model', 'lmstudio/' + raw,
        '--opencode-format', format, '--output-directory', directory
      ], io);
      assert.equal(result, 2);
      assert.equal(JSON.parse(io.error()).error.code, 'MODEL_INVALID');
      assert.equal(io.output(), '');
    }
  }
  assert.equal(f.requests.length, 0);
  assert.deepEqual(fs.readdirSync(directory), []);
});

// Pure observer qualification; all filesystem objects in these cases are memory fakes.
// Source-only test snippet for owned_scope_observer_draft1.js.
// Bound helper SHA-256:
// 1078D18E6944D989A427603029860759DE0ADA39EB67202E0A46918BC9FB1EBD
// This file was authored without running Node, the helper, or project code.
// Insert only where test, assert, path, and runWithOwnedScopeDiagnostics exist.
// Every filesystem object below is a memory fake. No import/export or real I/O.
// These cases qualify observer behavior, not the cause of the production failure.
{
  const diagnosticPrefix = 'FLEET_OWNED_SCOPE_DIAGNOSTIC ';
  const fixtureContext = Object.freeze({
    temporaryRoot: 'C:\\scope-observer-owned\\run-0123',
    directory: 'C:\\scope-observer-owned\\run-0123\\config'
  });
  const fixturePaths = path.win32;
  const resolvedDirectory = fixturePaths.resolve(fixtureContext.directory);
  const fixtureAncestors = (() => {
    const root = fixturePaths.parse(resolvedDirectory).root;
    const result = [root];
    for (const part of resolvedDirectory.slice(root.length).split(fixturePaths.sep)) {
      result.push(fixturePaths.join(result.at(-1), part));
    }
    return result;
  })();

  function fakeStats({ directory = true, symbolicLink = false, ino = 17n, dev = 5n } = {}) {
    return {
      dev,
      ino,
      isDirectory() { return directory; },
      isSymbolicLink() { return symbolicLink; }
    };
  }

  function memoryFilesystem({
    statsByPath = new Map(),
    errorsByPath = new Map(),
    nativeValue = resolvedDirectory,
    nativeError,
    nativeThrows = false
  } = {}) {
    const calls = [];
    const defaultStats = fakeStats();
    const filesystem = {
      lstatSync(...args) {
        calls.push({ method: 'lstatSync', receiver: this, args });
        if (errorsByPath.has(args[0])) throw errorsByPath.get(args[0]);
        return statsByPath.has(args[0]) ? statsByPath.get(args[0]) : defaultStats;
      },
      realpathSync() { throw new Error('Unexpected non-native realpath call'); }
    };
    filesystem.realpathSync.native = function (...args) {
      calls.push({ method: 'realpathSync.native', receiver: this, args });
      if (nativeThrows) throw nativeError;
      return nativeValue;
    };
    return { filesystem, calls, defaultStats };
  }

  function scopeError() {
    return Object.assign(new Error('Synthetic owned-scope failure'), {
      code: 'OUTPUT_SCOPE_INVALID'
    });
  }

  function thrownValue(operation) {
    let threw = false;
    let caught;
    try { operation(); } catch (error) { threw = true; caught = error; }
    assert.strictEqual(threw, true, 'The operation must still throw');
    return caught;
  }

  function oneReport(lines) {
    assert.strictEqual(lines.length, 1);
    assert.ok(lines[0].startsWith(diagnosticPrefix));
    assert.ok(lines[0].endsWith('\n'));
    assert.ok(lines[0].length <= 14000, 'Bound is UTF-16 code units, not bytes');
    return JSON.parse(lines[0].slice(diagnosticPrefix.length));
  }

  function optionsFor(memory, lines, extra = {}) {
    return {
      filesystem: memory.filesystem,
      paths: fixturePaths,
      platform: 'win32',
      emit: line => { lines.push(line); },
      ...extra
    };
  }

  function methodDescriptors(filesystem) {
    return {
      lstat: Object.getOwnPropertyDescriptor(filesystem, 'lstatSync'),
      native: Object.getOwnPropertyDescriptor(filesystem.realpathSync, 'native')
    };
  }

  function assertRestored(filesystem, before) {
    assert.deepStrictEqual(Object.getOwnPropertyDescriptor(filesystem, 'lstatSync'), before.lstat);
    assert.deepStrictEqual(Object.getOwnPropertyDescriptor(filesystem.realpathSync, 'native'), before.native);
  }

  // A controlled synchronous operation supplies known guard results. It is not
  // an imported or reconstructed production guard and makes only fake calls.
  function walkFakeAncestors(memory, failure, successValue) {
    for (const location of fixtureAncestors) {
      let value;
      try { value = memory.filesystem.lstatSync(location, { bigint: true }); }
      catch { throw failure; }
      if (!value.isDirectory() || value.isSymbolicLink() || value.ino === 0n) throw failure;
    }
    let canonical;
    try { canonical = memory.filesystem.realpathSync.native(resolvedDirectory); }
    catch { throw failure; }
    if (canonical.toLowerCase() !== resolvedDirectory.toLowerCase()) throw failure;
    return successValue;
  }

  // Only fault-injection cases use this small mock lifecycle fake. Ordinary
  // cases use the real test context to mock these memory-only fs objects.
  function faultMockContext({ failInstallKey, installError, failRestoreKey, restoreError } = {}) {
    const installs = [];
    const restores = [];
    const originals = [];
    return {
      installs,
      restores,
      context: {
        mock: {
          method(object, key, replacement) {
            installs.push(key);
            if (key === failInstallKey) throw installError;
            const descriptor = Object.getOwnPropertyDescriptor(object, key);
            originals.push({ object, key, descriptor });
            Object.defineProperty(object, key, { ...descriptor, value: replacement });
            replacement.mock = {
              restore() {
                restores.push(key);
                if (key === failRestoreKey) throw restoreError;
                Object.defineProperty(object, key, descriptor);
              }
            };
            return replacement;
          }
        }
      },
      restoreMemoryObjects() {
        // This repairs only the intentionally faulted fake objects after a case.
        for (const { object, key, descriptor } of originals.slice().reverse()) {
          Object.defineProperty(object, key, descriptor);
        }
      }
    };
  }

  test('scope diagnostic: matching success forwards once, preserves values and emits nothing', t => {
    const memory = memoryFilesystem();
    const before = methodDescriptors(memory.filesystem);
    const lines = [];
    const marker = Object.freeze({ result: 'same object' });
    const result = runWithOwnedScopeDiagnostics(t, fixtureContext,
      () => walkFakeAncestors(memory, scopeError(), marker), optionsFor(memory, lines));
    assert.strictEqual(result, marker);
    assert.deepStrictEqual(lines, []);
    assert.deepStrictEqual(memory.calls.map(call => call.method), [
      ...fixtureAncestors.map(() => 'lstatSync'), 'realpathSync.native'
    ]);
    assert.deepStrictEqual(memory.calls.map(call => call.args[0]), [...fixtureAncestors, resolvedDirectory]);
    for (const call of memory.calls.slice(0, -1)) {
      assert.strictEqual(call.receiver, memory.filesystem);
      assert.deepStrictEqual(call.args, [call.args[0], { bigint: true }]);
    }
    assert.strictEqual(memory.calls.at(-1).receiver, memory.filesystem.realpathSync);
    assert.deepStrictEqual(memory.calls.at(-1).args, [resolvedDirectory]);
    assertRestored(memory.filesystem, before);
  });

  test('scope diagnostic: explicit receivers, option objects and returned Stats identities survive forwarding', t => {
    const memory = memoryFilesystem();
    const lines = [];
    const receiver = Object.freeze({ receiver: 'owned memory token' });
    const lstatOptions = Object.freeze({ bigint: true, syntheticOption: 'keep' });
    const nativeOptions = Object.freeze({ encoding: 'utf8' });
    const result = runWithOwnedScopeDiagnostics(t, fixtureContext, () => {
      const info = Reflect.apply(memory.filesystem.lstatSync, receiver, [resolvedDirectory, lstatOptions]);
      assert.strictEqual(info, memory.defaultStats);
      return Reflect.apply(memory.filesystem.realpathSync.native, receiver, [resolvedDirectory, nativeOptions]);
    }, optionsFor(memory, lines));
    assert.strictEqual(result, resolvedDirectory);
    assert.strictEqual(memory.calls.length, 2);
    assert.strictEqual(memory.calls[0].receiver, receiver);
    assert.strictEqual(memory.calls[1].receiver, receiver);
    assert.strictEqual(memory.calls[0].args[1], lstatOptions);
    assert.strictEqual(memory.calls[1].args[1], nativeOptions);
    assert.deepStrictEqual(lines, []);
  });

  const ancestorCases = [
    { name: 'non-directory', reason: 'not_directory', stats: () => fakeStats({ directory: false }) },
    { name: 'symbolic link', reason: 'symbolic_link', stats: () => fakeStats({ symbolicLink: true }) },
    { name: 'zero BigInt inode', reason: 'zero_inode', stats: () => fakeStats({ ino: 0n }) },
    { name: 'lstat exception', reason: 'lstat_threw', throws: true }
  ];
  for (const [index, location] of fixtureAncestors.entries()) {
    for (const scenario of ancestorCases) {
      test(`scope diagnostic: ${scenario.name} at ancestor ${index} preserves first observation and scope error`, t => {
        const failure = scopeError();
        const rawFailure = Object.assign(new Error('Synthetic lstat error'), { code: 'EACCES' });
        const memory = memoryFilesystem({
          statsByPath: scenario.throws ? new Map() : new Map([[location, scenario.stats()]]),
          errorsByPath: scenario.throws ? new Map([[location, rawFailure]]) : new Map()
        });
        const before = methodDescriptors(memory.filesystem);
        const lines = [];
        assert.strictEqual(thrownValue(() => runWithOwnedScopeDiagnostics(t, fixtureContext,
          () => walkFakeAncestors(memory, failure, null), optionsFor(memory, lines))), failure);
        const report = oneReport(lines);
        assert.strictEqual(report.firstFailure.reason, scenario.reason);
        assert.strictEqual(report.firstFailure.location.value, location);
        assert.strictEqual(report.firstFailure.stage, 'ancestor_lstat');
        assert.strictEqual(report.lastStage, 'ancestor_lstat');
        assert.strictEqual(report.originalError.code.value, 'OUTPUT_SCOPE_INVALID');
        assert.strictEqual(report.restorationErrorCount, 0);
        assert.strictEqual(memory.calls.length, index + 1);
        assert.ok(memory.calls.every(call => call.method === 'lstatSync'));
        if (scenario.throws) {
          assert.strictEqual(report.firstFailure.outcome, 'throw');
          assert.strictEqual(report.firstFailure.error.code.value, 'EACCES');
        } else {
          assert.strictEqual(report.firstFailure.outcome, 'return');
          assert.strictEqual(report.firstFailure.bigintRequested, true);
          assert.strictEqual(report.firstFailure.inodeType, 'bigint');
        }
        assertRestored(memory.filesystem, before);
      });
    }
  }

  for (const nativeThrows of [false, true]) {
    test(`scope diagnostic: native realpath ${nativeThrows ? 'exception' : 'mismatch'} preserves operation error`, t => {
      const rawFailure = Object.assign(new Error('Synthetic native error'), { code: 'EIO' });
      const memory = memoryFilesystem({ nativeValue: 'C:\\different-owned-result', nativeThrows, nativeError: rawFailure });
      const failure = scopeError();
      const before = methodDescriptors(memory.filesystem);
      const lines = [];
      assert.strictEqual(thrownValue(() => runWithOwnedScopeDiagnostics(t, fixtureContext,
        () => walkFakeAncestors(memory, failure, null), optionsFor(memory, lines))), failure);
      const report = oneReport(lines);
      assert.strictEqual(report.firstFailure.reason, nativeThrows ? 'realpath_threw' : 'canonical_path_mismatch');
      assert.strictEqual(report.firstFailure.stage, 'native_realpath');
      assert.strictEqual(report.lastStage, 'native_realpath');
      assert.strictEqual(memory.calls.length, fixtureAncestors.length + 1);
      assert.strictEqual(memory.calls.filter(call => call.method === 'realpathSync.native').length, 1);
      if (nativeThrows) assert.strictEqual(report.firstFailure.error.code.value, 'EIO');
      else assert.strictEqual(report.firstFailure.matchesResolvedDirectory, false);
      assertRestored(memory.filesystem, before);
    });
  }

  test('scope diagnostic: Windows case-only realpath difference remains a success', t => {
    const memory = memoryFilesystem({ nativeValue: resolvedDirectory.toUpperCase() });
    const lines = [];
    const marker = {};
    assert.strictEqual(runWithOwnedScopeDiagnostics(t, fixtureContext,
      () => walkFakeAncestors(memory, scopeError(), marker), optionsFor(memory, lines)), marker);
    assert.deepStrictEqual(lines, []);
    assert.strictEqual(memory.calls.length, fixtureAncestors.length + 1);
  });

  test('scope diagnostic: observed BigInt identity is exact and numeric zero is not relabeled BigInt zero', t => {
    const large = 18446744073709551617001n;
    const info = fakeStats({ ino: 0, dev: large });
    const memory = memoryFilesystem({ statsByPath: new Map([[resolvedDirectory, info]]) });
    const lines = [];
    const failure = scopeError();
    assert.strictEqual(thrownValue(() => runWithOwnedScopeDiagnostics(t, fixtureContext, () => {
      assert.strictEqual(memory.filesystem.lstatSync(resolvedDirectory, { bigint: true }), info);
      throw failure;
    }, optionsFor(memory, lines))), failure);
    const frame = oneReport(lines).observations[0];
    assert.strictEqual(frame.dev.value, String(large));
    assert.strictEqual(frame.ino.value, '0');
    assert.strictEqual(frame.inodeType, 'number');
    assert.strictEqual(frame.zeroInode, false);
    assert.strictEqual(memory.calls.length, 1);
  });

  test('scope diagnostic: later failures do not replace the first observed rejection', t => {
    const first = fixtureAncestors[1];
    const second = fixtureAncestors[2];
    const memory = memoryFilesystem({ statsByPath: new Map([
      [first, fakeStats({ directory: false })], [second, fakeStats({ symbolicLink: true })]
    ]), nativeValue: 'C:\\different-owned-result' });
    const lines = [];
    const failure = scopeError();
    assert.strictEqual(thrownValue(() => runWithOwnedScopeDiagnostics(t, fixtureContext, () => {
      memory.filesystem.lstatSync(first, { bigint: true });
      memory.filesystem.lstatSync(second, { bigint: true });
      memory.filesystem.realpathSync.native(resolvedDirectory);
      throw failure;
    }, optionsFor(memory, lines))), failure);
    const report = oneReport(lines);
    assert.strictEqual(report.firstFailure.reason, 'not_directory');
    assert.strictEqual(report.firstFailure.location.value, first);
    assert.strictEqual(report.lastStage, 'native_realpath');
    assert.strictEqual(report.observations.length, 3);
    assert.strictEqual(memory.calls.length, 3);
  });

  test('scope diagnostic: unrelated fake I/O is forwarded but its path and result are not disclosed', t => {
    const secretPath = 'C:\\unrelated-memory-only\\DO_NOT_REPORT_THIS_TOKEN';
    const memory = memoryFilesystem({ nativeValue: secretPath });
    const lines = [];
    const failure = scopeError();
    assert.strictEqual(thrownValue(() => runWithOwnedScopeDiagnostics(t, fixtureContext, () => {
      memory.filesystem.lstatSync(fixtureAncestors[0], { bigint: true });
      memory.filesystem.lstatSync(secretPath, { bigint: true });
      assert.strictEqual(memory.filesystem.realpathSync.native(secretPath), secretPath);
      throw failure;
    }, optionsFor(memory, lines))), failure);
    const report = oneReport(lines);
    assert.strictEqual(report.observations.length, 1);
    assert.strictEqual(report.firstFailure, null);
    assert.strictEqual(report.lastStage, 'ancestor_lstat');
    assert.strictEqual(memory.calls.length, 3);
    assert.ok(!lines[0].includes('DO_NOT_REPORT_THIS_TOKEN'));
  });

  test('scope diagnostic: observation failure does not replace the returned Stats or operation error', t => {
    const observationFailure = new Error('Pure Stats method failure');
    const info = { dev: 1n, ino: 2n, isDirectory() { throw observationFailure; }, isSymbolicLink() { return false; } };
    const memory = memoryFilesystem({ statsByPath: new Map([[resolvedDirectory, info]]) });
    const lines = [];
    const failure = scopeError();
    assert.strictEqual(thrownValue(() => runWithOwnedScopeDiagnostics(t, fixtureContext, () => {
      // The observer adds pure Stats-method reads. Their failure is contained.
      assert.strictEqual(memory.filesystem.lstatSync(resolvedDirectory, { bigint: true }), info);
      throw failure;
    }, optionsFor(memory, lines))), failure);
    const report = oneReport(lines);
    assert.strictEqual(report.observationErrors, 1);
    assert.deepStrictEqual(report.observations, []);
    assert.strictEqual(memory.calls.length, 1);
  });

  test('scope diagnostic: ordinary non-scope errors are identical, silent and fully restored', t => {
    const memory = memoryFilesystem();
    const before = methodDescriptors(memory.filesystem);
    const lines = [];
    const failure = Object.assign(new Error('Unrelated operation failure'), { code: 'EOTHER' });
    assert.strictEqual(thrownValue(() => runWithOwnedScopeDiagnostics(t, fixtureContext,
      () => { throw failure; }, optionsFor(memory, lines))), failure);
    assert.deepStrictEqual(lines, []);
    assert.deepStrictEqual(memory.calls, []);
    assertRestored(memory.filesystem, before);
  });

  test('scope diagnostic: falsy thrown values remain thrown and unchanged', t => {
    for (const failure of [undefined, null, false, 0, '']) {
      const memory = memoryFilesystem();
      const before = methodDescriptors(memory.filesystem);
      const lines = [];
      assert.strictEqual(thrownValue(() => runWithOwnedScopeDiagnostics(t, fixtureContext,
        () => { throw failure; }, optionsFor(memory, lines))), failure);
      assert.deepStrictEqual(lines, []);
      assertRestored(memory.filesystem, before);
    }
  });

  test('scope diagnostic: frame and serialized-report bounds retain first failure without extra I/O', t => {
    const directory = 'C:\\' + 'owned'.repeat(500) + '\\config';
    const context = { temporaryRoot: directory, directory };
    const info = fakeStats({ ino: 0n, dev: '9'.repeat(2000) });
    const memory = memoryFilesystem({ statsByPath: new Map([[directory, info]]) });
    const lines = [];
    const failure = scopeError();
    assert.strictEqual(thrownValue(() => runWithOwnedScopeDiagnostics(t, context, () => {
      for (let index = 0; index < 80; index++) memory.filesystem.lstatSync(directory, { bigint: true });
      throw failure;
    }, optionsFor(memory, lines))), failure);
    const report = oneReport(lines);
    assert.strictEqual(report.firstFailure.reason, 'zero_inode');
    assert.strictEqual(report.firstFailure.location.truncated, true);
    assert.strictEqual(report.firstFailure.location.codeUnits, directory.length);
    assert.strictEqual(report.firstFailure.dev.truncated, true);
    assert.ok(report.observations.length < 32);
    assert.strictEqual(report.observations.length + report.droppedObservations, 80);
    assert.strictEqual(memory.calls.length, 80);
  });

  test('scope diagnostic: oversized report context uses the bounded fallback', t => {
    const memory = memoryFilesystem({ statsByPath: new Map([[resolvedDirectory, fakeStats({ ino: 0n })]]) });
    const lines = [];
    const failure = scopeError();
    assert.strictEqual(thrownValue(() => runWithOwnedScopeDiagnostics(t, fixtureContext, () => {
      memory.filesystem.lstatSync(resolvedDirectory, { bigint: true });
      throw failure;
    }, optionsFor(memory, lines, { platform: 'memory-platform-'.repeat(1200) }))), failure);
    const report = oneReport(lines);
    assert.strictEqual(report.reportTruncated, true);
    assert.deepStrictEqual(report.firstFailure, { stage: 'ancestor_lstat', reason: 'zero_inode' });
    assert.strictEqual(memory.calls.length, 1);
  });

  test('scope diagnostic: emitter failure cannot replace original error and happens after restoration', t => {
    const memory = memoryFilesystem();
    const before = methodDescriptors(memory.filesystem);
    const failure = scopeError();
    const emitFailure = new Error('Synthetic emitter failure');
    let emits = 0;
    let descriptorsAtEmission;
    assert.strictEqual(thrownValue(() => runWithOwnedScopeDiagnostics(t, fixtureContext,
      () => { throw failure; }, optionsFor(memory, [], { emit() {
        emits++;
        descriptorsAtEmission = methodDescriptors(memory.filesystem);
        throw emitFailure;
      } }))), failure);
    assert.strictEqual(emits, 1);
    assert.deepStrictEqual(descriptorsAtEmission, before);
    assertRestored(memory.filesystem, before);
  });

  test('scope diagnostic: second mock-install failure restores the first and never runs operation', () => {
    const memory = memoryFilesystem();
    const before = methodDescriptors(memory.filesystem);
    const installationFailure = Object.assign(new Error('Synthetic mock install failure'), { code: 'MOCK_INSTALL_FAILED' });
    const control = faultMockContext({ failInstallKey: 'native', installError: installationFailure });
    const lines = [];
    let operationCalls = 0;
    try {
      assert.strictEqual(thrownValue(() => runWithOwnedScopeDiagnostics(control.context, fixtureContext,
        () => { operationCalls++; }, optionsFor(memory, lines))), installationFailure);
      assert.strictEqual(operationCalls, 0);
      assert.deepStrictEqual(control.installs, ['lstatSync', 'native']);
      assert.deepStrictEqual(control.restores, ['lstatSync']);
      assert.deepStrictEqual(lines, []);
      assertRestored(memory.filesystem, before);
    } finally { control.restoreMemoryObjects(); }
  });

  test('scope diagnostic: failed restoration cannot replace operation error or skip the next restore', () => {
    const memory = memoryFilesystem();
    const before = methodDescriptors(memory.filesystem);
    const restorationFailure = new Error('Synthetic native mock restoration failure');
    const control = faultMockContext({ failRestoreKey: 'native', restoreError: restorationFailure });
    const failure = scopeError();
    const lines = [];
    try {
      assert.strictEqual(thrownValue(() => runWithOwnedScopeDiagnostics(control.context, fixtureContext,
        () => { throw failure; }, optionsFor(memory, lines))), failure);
      assert.deepStrictEqual(control.restores, ['native', 'lstatSync']);
      assert.strictEqual(memory.filesystem.lstatSync, before.lstat.value);
      assert.notStrictEqual(memory.filesystem.realpathSync.native, before.native.value);
      assert.strictEqual(oneReport(lines).restorationErrorCount, 1);
    } finally { control.restoreMemoryObjects(); }
    assertRestored(memory.filesystem, before);
  });

  test('scope diagnostic: restoration failure fails a successful operation with the same cleanup error', () => {
    const memory = memoryFilesystem();
    const before = methodDescriptors(memory.filesystem);
    const restorationFailure = new Error('Synthetic cleanup failure after operation success');
    const control = faultMockContext({ failRestoreKey: 'native', restoreError: restorationFailure });
    const lines = [];
    let operationCalls = 0;
    try {
      assert.strictEqual(thrownValue(() => runWithOwnedScopeDiagnostics(control.context, fixtureContext,
        () => { operationCalls++; return {}; }, optionsFor(memory, lines))), restorationFailure);
      assert.strictEqual(operationCalls, 1);
      assert.deepStrictEqual(control.restores, ['native', 'lstatSync']);
      assert.strictEqual(memory.filesystem.lstatSync, before.lstat.value);
      assert.deepStrictEqual(lines, []);
    } finally { control.restoreMemoryObjects(); }
    assertRestored(memory.filesystem, before);
  });
}
