'use strict';
// Explicit configuration preparation only; importing this module performs no I/O.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');
const { TextDecoder } = require('node:util');

const MAX_RESPONSE_BYTES = 262144;
const MAX_MODELS = 100;
const DEFAULT_TIMEOUT_MS = 2500;
const MAX_TIMEOUT_MS = 5000;
const MAX_HEADER_BYTES = 8192;
const ERRORS = Object.freeze({
  ENDPOINT_INVALID: 'Use an explicit HTTP loopback literal, port and /v1 endpoint.',
  MODEL_INVALID: 'Use lmstudio/ followed by a literal model identifier of 1 to 180 characters, without braces or controls.',
  FORMAT_INVALID: 'Select the OpenCode configuration format explicitly: v1 or v2.',
  TIMEOUT_INVALID: 'The inventory deadline must be an integer between 1 and 5000 milliseconds.',
  OUTPUT_SCOPE_INVALID: 'Use an existing owned absolute local directory without redirected ancestors.',
  OUTPUT_SCOPE_CHANGED: 'The output directory identity changed; no new publication is admitted.',
  OUTPUT_CONFLICT: 'The config destination is not an identical regular single-link file.',
  OUTPUT_WRITE_FAILED: 'Create-only config publication failed; existing destinations are never replaced.',
  INVENTORY_TIMEOUT: 'The local model inventory exceeded its total deadline.',
  INVENTORY_UNAVAILABLE: 'The local model inventory is unavailable.',
  INVENTORY_HTTP: 'The local model inventory did not return HTTP 200.',
  INVENTORY_TOO_LARGE: 'The local model inventory exceeded its response size limit.',
  INVENTORY_INVALID: 'The local model inventory is not a valid bounded JSON model list.',
  MODEL_NOT_SERVED: 'The selected model is not in the validated exposed local inventory.',
  ARGUMENTS_INVALID: 'Use an explicit models or prepare command with its required arguments.',
  OPERATION_FAILED: 'Local model configuration preparation failed.'
});
class LocalModelError extends Error {
  constructor(code) {
    super(ERRORS[code] || ERRORS.OPERATION_FAILED);
    this.name = 'LocalModelError';
    this.code = Object.hasOwn(ERRORS, code) ? code : 'OPERATION_FAILED';
  }
}
function fail(code) { throw new LocalModelError(code); }

function validateEndpoint(value) {
  if (typeof value !== 'string' || value.length > 200) fail('ENDPOINT_INVALID');
  // Parse the accepted grammar directly: URL normalization must not admit
  // shorthand, numeric/octal addresses, credentials, encoded paths or DNS.
  const match = /^http:\/\/(127\.0\.0\.1|\[::1\]):([1-9][0-9]{0,4})\/v1\/?$/.exec(value);
  if (!match || match[0] !== value || Number(match[2]) > 65535) fail('ENDPOINT_INVALID');
  return 'http://' + match[1] + ':' + match[2] + '/v1';
}
function validRawModel(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 180 &&
    value.trim() === value && !/[{}\u0000-\u001f\u007f-\u009f]/u.test(value);
}
function rawModelId(value) {
  if (typeof value !== 'string' || !value.startsWith('lmstudio/')) fail('MODEL_INVALID');
  const raw = value.slice('lmstudio/'.length);
  if (!validRawModel(raw)) fail('MODEL_INVALID');
  return raw;
}
function validateFormat(format) {
  if (format !== 'v1' && format !== 'v2') fail('FORMAT_INVALID');
  return format;
}
function serializeConfig(endpoint, model, format) {
  const address = validateEndpoint(endpoint);
  const raw = rawModelId(model);
  validateFormat(format);
  const provider = {
    name: 'LM Studio local',
    [format === 'v1' ? 'npm' : 'package']: format === 'v1'
      ? '@ai-sdk/openai-compatible' : '@opencode/ai/providers/openai-compatible',
    [format === 'v1' ? 'options' : 'settings']: { baseURL: address },
    models: Object.fromEntries([[raw, { name: raw }]])
  };
  return JSON.stringify({
    $schema: 'https://opencode.ai/config.json',
    [format === 'v1' ? 'provider' : 'providers']: { lmstudio: provider }
  }, null, 2) + '\n';
}
function decodeInventory(bytes) {
  let payload;
  try { payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { fail('INVENTORY_INVALID'); }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !Array.isArray(payload.data)) {
    fail('INVENTORY_INVALID');
  }
  const ids = new Set(), models = [];
  for (const row of payload.data) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || !validRawModel(row.id) || ids.has(row.id)) continue;
    ids.add(row.id);
    if (models.length < MAX_MODELS) models.push({ id: row.id });
  }
  return { models, count: ids.size, truncated: ids.size > models.length };
}
async function modelsSnapshot(endpoint, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  // All caller-controlled inputs are rejected before any transport is created.
  const address = validateEndpoint(endpoint);
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) fail('TIMEOUT_INVALID');
  const match = /^http:\/\/(127\.0\.0\.1|\[::1\]):([0-9]+)\/v1$/.exec(address);
  const hostname = match[1] === '[::1]' ? '::1' : match[1];
  const deadline = performance.now() + timeoutMs;
  return new Promise(resolve => {
    let agent, request, response, settled = false, size = 0;
    const chunks = [];
    // One timer covers connection, headers and every body byte. Receiving data
    // never extends the deadline, and no redirect or retry is attempted.
    const timer = setTimeout(() => finish('INVENTORY_TIMEOUT'), timeoutMs);
    function expired() { return performance.now() >= deadline; }
    function finish(code, inventory) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (response) response.destroy();
      if (request) request.destroy();
      if (agent) agent.destroy();
      resolve(code ? {
        provider: 'lmstudio', endpoint: address, available: false,
        models: [], count: 0, truncated: false,
        error: { code, message: ERRORS[code] }
      } : {
        provider: 'lmstudio', endpoint: address, available: true, ...inventory
      });
    }
    try {
      // A private agent never consumes the global agent or ambient proxy
      // settings, including NODE_USE_ENV_PROXY on recent Node versions.
      agent = new http.Agent({
        keepAlive: false, maxSockets: 1, maxTotalSockets: 1, proxyEnv: {}
      });
      request = http.request({
        protocol: 'http:', hostname, port: Number(match[2]),
        method: 'GET', path: '/v1/models', agent,
        headers: { Accept: 'application/json', Connection: 'close' },
        maxHeaderSize: MAX_HEADER_BYTES,
        lookup: (_host, _options, callback) => callback(new LocalModelError('ENDPOINT_INVALID'))
      }, incoming => {
        response = incoming;
        incoming.on('aborted', () => finish('INVENTORY_UNAVAILABLE'));
        incoming.on('error', () => finish('INVENTORY_UNAVAILABLE'));
        if (expired()) return finish('INVENTORY_TIMEOUT');
        if (incoming.statusCode !== 200) return finish('INVENTORY_HTTP');
        const length = incoming.headers['content-length'];
        if (length !== undefined && (!/^[0-9]+$/.test(length) || Number(length) > MAX_RESPONSE_BYTES)) {
          return finish('INVENTORY_TOO_LARGE');
        }
        const encoding = incoming.headers['content-encoding'];
        if (encoding && encoding.toLowerCase() !== 'identity') return finish('INVENTORY_INVALID');
        incoming.on('data', chunk => {
          if (settled) return;
          if (expired()) return finish('INVENTORY_TIMEOUT');
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) return finish('INVENTORY_TOO_LARGE');
          chunks.push(chunk);
        });
        incoming.on('end', () => {
          if (settled) return;
          if (expired()) return finish('INVENTORY_TIMEOUT');
          if (!incoming.complete) return finish('INVENTORY_UNAVAILABLE');
          try {
            const inventory = decodeInventory(Buffer.concat(chunks, size));
            if (expired()) return finish('INVENTORY_TIMEOUT');
            finish(null, inventory);
          } catch { finish('INVENTORY_INVALID'); }
        });
      });
      request.on('error', () => finish(expired() ? 'INVENTORY_TIMEOUT' : 'INVENTORY_UNAVAILABLE'));
      request.end();
    } catch { finish(expired() ? 'INVENTORY_TIMEOUT' : 'INVENTORY_UNAVAILABLE'); }
  });
}

function localDirectoryPath(value) {
  if (typeof value !== 'string' || value.length > 4096 ||
      /[\u0000-\u001f\u007f]/u.test(value) || !path.isAbsolute(value) ||
      /^[\\/]{2}/.test(value)) fail('OUTPUT_SCOPE_INVALID');
  if (process.platform === 'win32') {
    if (!/^[a-z]:[\\/]/i.test(value) || value.slice(2).includes(':')) fail('OUTPUT_SCOPE_INVALID');
    const parts = value.slice(3).split(/[\\/]/);
    if (parts.some(part => part === '.' || part === '..' || /[. ]$/.test(part) ||
        /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(part))) fail('OUTPUT_SCOPE_INVALID');
  } else if (value.includes('\\') || value.includes(':') ||
             value.split('/').some(part => part === '.' || part === '..')) {
    fail('OUTPUT_SCOPE_INVALID');
  }
  const directory = path.resolve(value);
  if (directory === path.parse(directory).root) fail('OUTPUT_SCOPE_INVALID');
  return directory;
}
function sameIdentity(a, b) { return a.dev === b.dev && a.ino === b.ino; }
function normalizedPath(value) { return process.platform === 'win32' ? value.toLowerCase() : value; }
function directoryScope(value) {
  const directory = localDirectoryPath(value);
  const root = path.parse(directory).root;
  const locations = [root];
  for (const part of directory.slice(root.length).split(path.sep)) locations.push(path.join(locations.at(-1), part));
  try {
    const ancestors = locations.map(location => {
      const stat = fs.lstatSync(location, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink() || stat.ino === 0n) fail('OUTPUT_SCOPE_INVALID');
      return { location, dev: stat.dev, ino: stat.ino };
    });
    if (normalizedPath(fs.realpathSync.native(directory)) !== normalizedPath(directory)) fail('OUTPUT_SCOPE_INVALID');
    return { directory, ancestors };
  } catch { fail('OUTPUT_SCOPE_INVALID'); }
}
function verifyScope(scope) {
  try {
    for (const ancestor of scope.ancestors) {
      const stat = fs.lstatSync(ancestor.location, { bigint: true });
      if (!stat.isDirectory() || stat.isSymbolicLink() || !sameIdentity(stat, ancestor)) fail('OUTPUT_SCOPE_CHANGED');
    }
    if (normalizedPath(fs.realpathSync.native(scope.directory)) !== normalizedPath(scope.directory)) fail('OUTPUT_SCOPE_CHANGED');
  } catch { fail('OUTPUT_SCOPE_CHANGED'); }
}
function existingMatches(file, bytes) {
  let before;
  try { before = fs.lstatSync(file, { bigint: true }); }
  catch (error) { if (error.code === 'ENOENT') return false; fail('OUTPUT_CONFLICT'); }
  if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n ||
      before.size !== BigInt(bytes.length)) fail('OUTPUT_CONFLICT');
  let fd;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || !sameIdentity(before, opened) ||
        opened.size !== BigInt(bytes.length)) fail('OUTPUT_CONFLICT');
    const actual = Buffer.alloc(bytes.length + 1);
    let offset = 0, count;
    do {
      count = fs.readSync(fd, actual, offset, actual.length - offset, offset);
      offset += count;
    } while (count && offset < actual.length);
    const after = fs.fstatSync(fd, { bigint: true });
    const current = fs.lstatSync(file, { bigint: true });
    if (!sameIdentity(opened, after) || !sameIdentity(opened, current) ||
        after.nlink !== 1n || current.nlink !== 1n || current.isSymbolicLink() ||
        after.size !== opened.size || after.mtimeNs !== opened.mtimeNs ||
        offset !== bytes.length || !actual.subarray(0, offset).equals(bytes)) fail('OUTPUT_CONFLICT');
    return true;
  } catch { fail('OUTPUT_CONFLICT'); }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}
function publication(scope, contents, format) {
  const bytes = Buffer.from(contents, 'utf8');
  const file = path.join(scope.directory, 'opencode-lmstudio.' + format + '.json');
  const result = created => ({
    file, sha256: crypto.createHash('sha256').update(bytes).digest('hex'), created
  });
  verifyScope(scope);
  if (existingMatches(file, bytes)) {
    verifyScope(scope);
    return result(false);
  }
  let temporary, temporaryIdentity, fd;
  try {
    temporary = path.join(scope.directory, '.lmstudio-config-' + crypto.randomUUID() + '.tmp');
    fd = fs.openSync(temporary, 'wx', 0o600);
    temporaryIdentity = fs.fstatSync(fd, { bigint: true });
    fs.writeFileSync(fd, bytes);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    verifyScope(scope);
    try { fs.linkSync(temporary, file); }
    catch (error) {
      if (error.code === 'EEXIST' && existingMatches(file, bytes)) {
        verifyScope(scope);
        return result(false);
      }
      if (error.code === 'EEXIST') fail('OUTPUT_CONFLICT');
      fail('OUTPUT_WRITE_FAILED');
    }
    const published = fs.lstatSync(file, { bigint: true });
    if (!published.isFile() || published.isSymbolicLink() ||
        !sameIdentity(published, temporaryIdentity)) fail('OUTPUT_WRITE_FAILED');
    // Remove only the temporary name created by this call. The final pathname
    // is never deleted or replaced, including when a later verification fails.
    const owned = fs.lstatSync(temporary, { bigint: true });
    if (!sameIdentity(owned, temporaryIdentity) || owned.isSymbolicLink()) fail('OUTPUT_WRITE_FAILED');
    fs.unlinkSync(temporary); temporary = undefined;
    if (!existingMatches(file, bytes)) fail('OUTPUT_WRITE_FAILED');
    verifyScope(scope);
    return result(true);
  } catch (error) {
    if (error instanceof LocalModelError) throw error;
    fail('OUTPUT_WRITE_FAILED');
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
    if (temporary && temporaryIdentity) {
      // An identity mismatch leaves the name untouched; it is no longer ours.
      try {
        const current = fs.lstatSync(temporary, { bigint: true });
        if (sameIdentity(current, temporaryIdentity) && !current.isSymbolicLink()) fs.unlinkSync(temporary);
      } catch { /* No destination or unrelated temporary path is removed. */ }
    }
  }
}
function createScopedConfig(directory, endpoint, model, format) {
  const contents = serializeConfig(endpoint, model, format);
  return publication(directoryScope(directory), contents, format);
}
async function prepareConfig({ endpoint, model, format, outputDirectory }, options = {}) {
  const address = validateEndpoint(endpoint), raw = rawModelId(model);
  const contents = serializeConfig(address, model, format);
  const scope = directoryScope(outputDirectory);
  // Reject an existing conflict before any network. Retain the original
  // ancestor identities across the bounded inventory request.
  existingMatches(path.join(scope.directory, 'opencode-lmstudio.' + format + '.json'), Buffer.from(contents));
  const inventory = await modelsSnapshot(address, options);
  if (!inventory.available) fail(inventory.error.code);
  if (!inventory.models.some(entry => entry.id === raw)) fail('MODEL_NOT_SERVED');
  const written = publication(scope, contents, format);
  return {
    provider: 'lmstudio', endpoint: address, model, format, ...written,
    inferencePerformed: false, processesStarted: 0
  };
}
const HELP = [
  'Explicit local LM Studio configuration preparation; no process is launched.',
  'Usage:',
  '  node local-model-config.js models --endpoint http://127.0.0.1:PORT/v1',
  '  node local-model-config.js prepare --endpoint URL --model lmstudio/MODEL_ID',
  '    --opencode-format v1|v2 --output-directory ABSOLUTE_OWNED_DIRECTORY',
  'The existing local output directory receives a create-only, non-autoload JSON file.',
  'OpenCode versions/configuration and actual inference are not probed or verified.',
  ''
].join('\n');
function parseArguments(argv) {
  if (!Array.isArray(argv) || argv.some(value => typeof value !== 'string')) fail('ARGUMENTS_INVALID');
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) return { help: true };
  const [command, ...rest] = argv;
  if (command !== 'models' && command !== 'prepare') fail('ARGUMENTS_INVALID');
  const allowed = command === 'models'
    ? ['--endpoint'] : ['--endpoint', '--model', '--opencode-format', '--output-directory'];
  const values = new Map();
  for (let i = 0; i < rest.length; i += 2) {
    if (!allowed.includes(rest[i]) || values.has(rest[i]) || !rest[i + 1] ||
        rest[i + 1].startsWith('--')) fail('ARGUMENTS_INVALID');
    values.set(rest[i], rest[i + 1]);
  }
  if (values.size !== allowed.length) fail('ARGUMENTS_INVALID');
  return {
    command, endpoint: values.get('--endpoint'), model: values.get('--model'),
    format: values.get('--opencode-format'), outputDirectory: values.get('--output-directory')
  };
}
async function runCli(argv, { stdout = process.stdout, stderr = process.stderr } = {}) {
  try {
    const args = parseArguments(argv);
    if (args.help) { stdout.write(HELP); return 0; }
    const result = args.command === 'models'
      ? await modelsSnapshot(args.endpoint) : await prepareConfig(args);
    if (result.available === false) fail(result.error.code);
    stdout.write(JSON.stringify(result) + '\n');
    return 0;
  } catch (error) {
    const safe = error instanceof LocalModelError ? error : new LocalModelError('OPERATION_FAILED');
    stderr.write(JSON.stringify({ error: { code: safe.code, message: safe.message } }) + '\n');
    return ['ARGUMENTS_INVALID', 'ENDPOINT_INVALID', 'MODEL_INVALID', 'FORMAT_INVALID',
      'TIMEOUT_INVALID', 'OUTPUT_SCOPE_INVALID'].includes(safe.code) ? 2 : 1;
  }
}
if (require.main === module) {
  runCli(process.argv.slice(2)).then(code => { process.exitCode = code; });
}
module.exports = {
  validateEndpoint, rawModelId, serializeConfig, modelsSnapshot,
  createScopedConfig, prepareConfig, parseArguments, runCli,
  LocalModelError, MAX_RESPONSE_BYTES, MAX_MODELS, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS
};
