'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {createRequire} = require('node:module');
const {pathToFileURL} = require('node:url');

const DEFAULT_ENDPOINT = 'http://127.0.0.1:4330/mcp';
const CACHE_MS = 20_000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const repositoryRoot = path.resolve(__dirname, '..');

function bridgeError(code) {
  return Object.assign(new Error(code), {code});
}

function validateMcpEndpoint(value) {
  let url;
  try { url = new URL(value); } catch { throw bridgeError('BRIDGE_ENDPOINT_INVALID'); }
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname) ||
      url.username || url.password || url.pathname !== '/mcp' || url.search || url.hash ||
      !url.port || !Number.isInteger(Number(url.port)) || Number(url.port) < 1 || Number(url.port) > 65535) {
    throw bridgeError('BRIDGE_ENDPOINT_INVALID');
  }
  return url;
}

function readTokenFile(tokenFile) {
  if (typeof tokenFile !== 'string' || !tokenFile.trim() || !path.isAbsolute(tokenFile)) {
    throw bridgeError('BRIDGE_READ_CREDENTIAL_UNCONFIGURED');
  }
  let resolved, stat;
  try { resolved = fs.realpathSync.native(tokenFile); stat = fs.statSync(resolved); }
  catch { throw bridgeError('BRIDGE_READ_CREDENTIAL_UNAVAILABLE'); }
  const relative = path.relative(repositoryRoot, resolved);
  if (!relative || (!relative.startsWith('..' + path.sep) && relative !== '..' && !path.isAbsolute(relative))) {
    throw bridgeError('BRIDGE_READ_CREDENTIAL_IN_REPOSITORY');
  }
  if (!stat.isFile() || stat.size < 32 || stat.size > 4096) throw bridgeError('BRIDGE_READ_CREDENTIAL_INVALID');
  let token;
  try { token = fs.readFileSync(resolved, 'utf8').trim(); }
  catch { throw bridgeError('BRIDGE_READ_CREDENTIAL_UNAVAILABLE'); }
  if (!/^[A-Za-z0-9._~+/-]{32,2048}={0,2}$/.test(token)) throw bridgeError('BRIDGE_READ_CREDENTIAL_INVALID');
  return token;
}

let sdkPromise;
function loadSdk() {
  if (!sdkPromise) {
    const bridgeRequire = createRequire(path.join(repositoryRoot, 'packages', 'orchestration-bridge', 'package.json'));
    sdkPromise = Promise.resolve().then(() => import(pathToFileURL(bridgeRequire.resolve('@modelcontextprotocol/client')).href))
      .catch(() => { sdkPromise = null; throw bridgeError('BRIDGE_CLIENT_UNAVAILABLE'); });
  }
  return sdkPromise;
}

/** The only application-level tool this client can invoke is get_fleet_status. */
async function requestFleetStatus({endpoint, token, timeoutMs = 8000, sdkLoader = loadSdk, fetcher = globalThis.fetch}) {
  const url = validateMcpEndpoint(endpoint);
  const abort = new AbortController();
  let client, timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => { abort.abort(); reject(bridgeError('BRIDGE_TIMEOUT')); }, timeoutMs);
  });
  const operation = (async () => {
    const {Client, StreamableHTTPClientTransport} = await sdkLoader();
    if (abort.signal.aborted) throw bridgeError('BRIDGE_TIMEOUT');
    const guardedFetch = async (address, init = {}) => {
      if (new URL(address).href !== url.href || String(init.method || 'GET').toUpperCase() !== 'POST') {
        throw bridgeError('BRIDGE_TRANSPORT_REFUSED');
      }
      const signal = init.signal ? AbortSignal.any([abort.signal, init.signal]) : abort.signal;
      const response = await fetcher(address, {...init, signal, redirect: 'error'});
      if (response.status >= 300 && response.status < 400) throw bridgeError('BRIDGE_REDIRECT_REFUSED');
      if (Number(response.headers.get('content-length') || 0) > MAX_RESPONSE_BYTES) throw bridgeError('BRIDGE_RESPONSE_TOO_LARGE');
      if (!response.body) return response;
      let received = 0;
      const body = response.body.pipeThrough(new TransformStream({
        transform(chunk, controller) {
          received += chunk.byteLength;
          if (received > MAX_RESPONSE_BYTES) throw bridgeError('BRIDGE_RESPONSE_TOO_LARGE');
          controller.enqueue(chunk);
        }
      }));
      return new Response(body, {status: response.status, statusText: response.statusText, headers: response.headers});
    };
    const transport = new StreamableHTTPClientTransport(url, {
      requestInit: {headers: {Authorization: 'Bearer ' + token}, signal: abort.signal, redirect: 'error'},
      fetch: guardedFetch
    });
    client = new Client({name: 'fleet-control-bridge-reader', version: '0.1.0'});
    client.onerror = () => {};
    await client.connect(transport);
    if (abort.signal.aborted) throw bridgeError('BRIDGE_TIMEOUT');
    const result = await client.callTool({name: 'get_fleet_status', arguments: {}});
    if (result?.isError) throw bridgeError('BRIDGE_TOOL_UNAVAILABLE');
    if (result?.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
    const block = result?.content?.find(item => item.type === 'text' && typeof item.text === 'string');
    if (!block || Buffer.byteLength(block.text) > MAX_RESPONSE_BYTES) throw bridgeError('BRIDGE_RESPONSE_INVALID');
    try { return JSON.parse(block.text); } catch { throw bridgeError('BRIDGE_RESPONSE_INVALID'); }
  })();
  try { return await Promise.race([operation, deadline]); }
  finally {
    clearTimeout(timer);
    abort.abort();
    if (client) {
      // Closing the stateless client cannot authorize an orchestration action.
      void Promise.resolve().then(() => client.close()).catch(() => {});
    }
  }
}

const cleanText = (value, max = 160) => typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, max) : null;
const count = value => Number.isInteger(value) && value >= 0 ? value : null;
const stateText = value => cleanText(value, 80) || 'UNKNOWN';
const record = value => value && typeof value === 'object' && !Array.isArray(value);

/** Deliberately omit credentials, local paths, goals, transcripts and raw receipts. */
function projectFleetStatus(raw) {
  if (!record(raw) || !record(raw.source) || !record(raw.target) || !record(raw.policy)) {
    throw bridgeError('BRIDGE_RESPONSE_INVALID');
  }
  const sourceAvailable = raw.source.available === true;
  const targetAvailable = raw.target.available === true;
  const operations = Array.isArray(raw.ownership?.operations) ? raw.ownership.operations.slice(0, 20) : [];
  const summaries = operations.map(item => ({
    operationId: cleanText(item.operationId), workerId: cleanText(item.workerId),
    kind: cleanText(item.kind, 48), status: stateText(item.status || item.state),
    phase: stateText(item.phase), errorCode: cleanText(item.error?.code, 80),
    qualification: cleanText(item.qualification, 80)
  }));
  const claims = Array.isArray(raw.ownership?.ownership) ? raw.ownership.ownership : [];
  const workers = Array.isArray(raw.pilot?.workers) ? raw.pilot.workers.slice(0, 2) : [];
  const nativeWorkers = workers.map(item => {
    const observation = record(item.observation) ? item.observation : {};
    const evidence = record(observation.evidence) && observation.evidence.observed === true &&
      typeof observation.evidence.source === 'string' && observation.evidence.source.startsWith('native-')
      ? observation.evidence : null;
    const released = ['released', 'already_released'].includes(item.release?.state);
    const dispatch = observation.dispatch?.worker || observation.dispatch?.dispatch || observation.dispatch || {};
    const workerState = released ? (item.stopConfirmed === true ? 'RELEASED' : 'RELEASED_STOP_UNCONFIRMED')
      : item.stopConfirmed === true ? 'STOPPED' : dispatch.state || dispatch.status || evidence?.dispatchState || 'UNKNOWN';
    return {
      id: cleanText(item.id || item.workerId),
      status: stateText(workerState),
      stopConfirmed: item.stopConfirmed === true,
      ownershipReleased: item.ownershipReleased === true,
      model: evidence ? cleanText(evidence.model, 80) : null,
      effort: evidence ? cleanText(evidence.effort, 32) : null,
      fast: evidence && typeof evidence.fast === 'boolean' ? evidence.fast : null,
      evidenceSource: evidence ? cleanText(evidence.source, 100) : null,
      observedAt: cleanText(observation.checkedAt || evidence?.observedAt, 48)
    };
  });
  const evidenceTimes = nativeWorkers.map(item => item.observedAt).filter(value => value && Number.isFinite(Date.parse(value))).sort();
  const isolatedPass = raw.pilot?.qualification === 'PASS' && raw.pilot?.qualificationScope === 'ISOLATED_EXECUTION_ONLY';
  return {
    observedAt: cleanText(raw.observedAt, 48),
    projectId: cleanText(raw.projectId),
    source: {
      id: cleanText(raw.source.id), provider: 'Orchestrator.inc', available: sourceAvailable,
      port: count(raw.source.port), sessionCount: sourceAvailable ? count(raw.source.sessionCount) : null,
      campaignMode: sourceAvailable ? cleanText(raw.source.campaignMode, 64) : null,
      counts: sourceAvailable && record(raw.source.counts) ? Object.fromEntries(Object.entries(raw.source.counts)
        .slice(0, 32).filter(([, value]) => count(value) !== null).map(([key, value]) => [cleanText(key, 80), value])) : {}
    },
    target: {
      provider: 'Orca', available: targetAvailable,
      version: cleanText(raw.target.version, 80), runtimeId: cleanText(raw.target.runtimeId)
    },
    policy: {
      pilotLimit: count(raw.policy.pilotLimit),
      fullCutoverEnabled: raw.policy.fullCutoverEnabled === true,
      noDispatchOnStart: raw.policy.noDispatchOnStart === true,
      model: cleanText(raw.policy.model, 80), effort: cleanText(raw.policy.effort, 32),
      fast: typeof raw.policy.fast === 'boolean' ? raw.policy.fast : null,
      readOnly: true
    },
    pilot: {
      status: stateText(raw.pilot?.status),
      executionQualified: isolatedPass || raw.pilot?.executionQualified === true,
      qualification: stateText(raw.pilot?.qualification),
      qualificationScope: cleanText(raw.pilot?.qualificationScope, 80),
      migrationContinuityQualified: raw.pilot?.sourceMigrationQualified === true || raw.pilot?.migrationContinuityQualified === true,
      updatedAt: cleanText(raw.pilot?.updatedAt, 48),
      evidenceObservedAt: evidenceTimes.at(-1) || null,
      workers: nativeWorkers
    },
    migrationContinuity: {
      status: stateText(raw.migrationContinuity?.status),
      reasons: Array.isArray(raw.migrationContinuity?.reasons) ? raw.migrationContinuity.reasons.slice(0, 8).map(value => cleanText(value, 280)).filter(Boolean) : []
    },
    ownership: {
      lifetimeWorkers: count(raw.ownership?.lifetimeWorkers),
      activeClaims: claims.filter(item => item.released === false || item.released === 0).length,
      heldOperations: summaries.filter(item => item.status === 'HOLD').length,
      operations: summaries,
      leaseExpiryTransfersOwnership: raw.ownership?.leaseExpiryTransfersOwnership === true
    }
  };
}

const SAFE_ERRORS = new Set([
  'BRIDGE_ENDPOINT_INVALID', 'BRIDGE_READ_CREDENTIAL_UNCONFIGURED', 'BRIDGE_READ_CREDENTIAL_UNAVAILABLE',
  'BRIDGE_READ_CREDENTIAL_IN_REPOSITORY', 'BRIDGE_READ_CREDENTIAL_INVALID', 'BRIDGE_CLIENT_UNAVAILABLE',
  'BRIDGE_TIMEOUT', 'BRIDGE_TRANSPORT_REFUSED', 'BRIDGE_REDIRECT_REFUSED', 'BRIDGE_RESPONSE_TOO_LARGE',
  'BRIDGE_TOOL_UNAVAILABLE', 'BRIDGE_RESPONSE_INVALID'
]);

function createOrchestrationBridge({
  endpoint = process.env.MTECH_BRIDGE_MCP_URL || DEFAULT_ENDPOINT,
  tokenFile = process.env.MTECH_BRIDGE_READ_TOKEN_FILE,
  timeoutMs = 8000,
  cacheMs = CACHE_MS,
  now = Date.now,
  readSecret = readTokenFile,
  request = requestFleetStatus
} = {}) {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 50 || timeoutMs > 15000) throw bridgeError('BRIDGE_TIMEOUT_INVALID');
  if (!Number.isInteger(cacheMs) || cacheMs < 0 || cacheMs > CACHE_MS) throw bridgeError('BRIDGE_CACHE_INVALID');
  let cached = null, cachedAt = 0, inFlight = null, lastKnown = null;
  function copy(value) {
    return {...structuredClone(value), cache: {ageMs: Math.max(0, now() - cachedAt), ttlMs: cacheMs}};
  }
  async function status() {
    if (cached && now() - cachedAt < cacheMs) return copy(cached);
    if (inFlight) return inFlight.then(copy);
    inFlight = (async () => {
      try {
        validateMcpEndpoint(endpoint);
        const token = readSecret(tokenFile);
        const raw = await request({endpoint, token, timeoutMs});
        const snapshot = projectFleetStatus(raw);
        lastKnown = {...snapshot, fetchedAt: new Date(now()).toISOString()};
        cached = {available: true, ...lastKnown, readOnly: true};
      } catch (error) {
        cached = {
          available: false, readOnly: true, observedAt: new Date(now()).toISOString(),
          error: {code: SAFE_ERRORS.has(error?.code) ? error.code : 'BRIDGE_UNAVAILABLE', message: 'Current orchestration telemetry is unavailable. Existing work has not been changed.'},
          lastKnown: lastKnown ? {...lastKnown, stale: true} : null
        };
      }
      cachedAt = now();
      return cached;
    })();
    try { return copy(await inFlight); }
    finally { inFlight = null; }
  }
  return {status};
}

module.exports = {createOrchestrationBridge, requestFleetStatus, projectFleetStatus, validateMcpEndpoint, readTokenFile, DEFAULT_ENDPOINT, CACHE_MS};
