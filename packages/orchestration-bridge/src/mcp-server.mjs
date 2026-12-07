import http from 'node:http';
import { McpServer, createMcpHandler } from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { toNodeHandler } from '@modelcontextprotocol/node';
import * as z from 'zod/v4';
import { checkLocalRequest, createTokenAuthorizer, redactToolResult, safeToolFailure } from './auth.mjs';

export const MAX_REQUEST_BYTES = 64 * 1024;
const id = z.string().min(1).max(160).regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
const empty = z.object({}).strict();
const project = z.object({ projectId: id }).strict();
const operation = z.object({ operationId: id }).strict();

const TOOL_DEFINITIONS = [
  ['discover_orchestrators', 'discoverOrchestrators', empty, true, 'Inspect configured Orchestrator and Orca instances and verified capabilities.'],
  ['list_projects', 'listProjects', empty, true, 'List projects from the configured instances.'],
  ['list_agents', 'listAgents', project, true, 'List a project’s agent identities, goals and current status.'],
  ['get_fleet_status', 'getFleetStatus', empty, true, 'Read unified fleet telemetry, holds and pilot limits.'],
  ['export_project', 'exportProject', project, false, 'Create a private non-destructive export. Authentication remains in its existing profile.'],
  ['plan_migration', 'planMigration', z.object({ projectId: id, workerIds: z.array(id).min(1).max(2) }).strict(), false, 'Persist a two-worker migration dry run with source identity and capability gates.'],
  ['migrate_agent', 'migrateAgent', z.object({ planId: id, workerId: id, operationId: id }).strict(), false, 'Attempt the selected planned handoff; refuse unsupported session continuity or source fencing.'],
  ['verify_migration', 'verifyMigration', operation, false, 'Verify source exclusion, target session continuity and ownership, then record a receipt.'],
  ['rollback_migration', 'rollbackMigration', operation, false, 'Restore source ownership only after proving target quiescence; preserve worktree edits.'],
  ['adopt_worktrees', 'adoptWorktrees', project, false, 'Register existing worktrees in Orca without launching workers or moving their files.'],
  ['start_pilot', 'startPilot', operation, false, 'Start the configured isolated two-worker Luna Medium pilot, subject to durable admission gates.'],
  ['pilot_status', 'pilotStatus', empty, true, 'Read the stored isolated pilot result without polling workers, changing ownership, or recording new qualification.'],
  ['verify_pilot', 'verifyPilot', empty, false, 'Observe the existing isolated pilot and record qualification and native-session ownership evidence; never launch a new worker.'],
  ['rollback_pilot', 'rollbackPilot', operation, false, 'Stop only bridge-owned pilot workers and preserve their evidence and worktrees.'],
];

export function createMcpServer({ service, scope = 'read' }) {
  if (!service || !['read', 'operate'].includes(scope)) throw new Error('Invalid bridge service or scope.');
  const server = new McpServer(
    { name: 'm-techlabs-orchestration', version: '0.1.0' },
    { instructions: 'Inspect capabilities and dry-run receipts before migration. Unsupported ownership fencing or native session continuity leaves a HOLD. Full fleet cutover is not exposed. All mutations use the bridge service and its durable two-worker admission limit.' },
  );
  for (const [name, method, inputSchema, readOnly, description] of TOOL_DEFINITIONS) {
    if (scope === 'read' && !readOnly) continue;
    server.registerTool(name, {
      description,
      inputSchema,
      annotations: {
        readOnlyHint: readOnly,
        destructiveHint: !readOnly && /^(?:migrate|rollback|start)_/.test(name),
        idempotentHint: readOnly || ['migrate_agent', 'rollback_migration', 'start_pilot', 'rollback_pilot'].includes(name),
        openWorldHint: false,
      },
    }, async input => {
      try {
        if (typeof service[method] !== 'function') throw Object.assign(new Error(), { code: 'CAPABILITY_UNAVAILABLE' });
        const result = redactToolResult(await service[method](input));
        const structuredContent = result && typeof result === 'object' && !Array.isArray(result) ? result : { result };
        return { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent };
      } catch (error) {
        const result = safeToolFailure(error);
        return { isError: true, content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result };
      }
    });
  }
  return server;
}

function reply(res, status, error) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...(status === 401 ? { 'WWW-Authenticate': 'Bearer realm="m-techlabs-orchestration"' } : {}),
  });
  res.end(JSON.stringify({ error }));
}

/** Returns an unstarted Node HTTP server. .listen() always binds to 127.0.0.1. */
export function createHttpServer({ service, port = 4330, tokenFile, readTokenFile }) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('Invalid bridge port.');
  const authorize = createTokenAuthorizer({ tokenFile, readTokenFile });
  const handler = createMcpHandler(({ authInfo }) => {
    const scope = authInfo?.scopes?.includes('bridge:operate') ? 'operate' : 'read';
    return createMcpServer({ service, scope });
  }, { legacy: 'stateless', responseMode: 'auto', maxRequestBodySize: MAX_REQUEST_BYTES, maxSubscriptions: 0 });
  const dispatch = toNodeHandler(handler, { maxRequestBodySize: MAX_REQUEST_BYTES });
  const server = http.createServer({ maxHeaderSize: 16 * 1024 }, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    try {
      const localPort = server.address()?.port;
      if (!checkLocalRequest(req, localPort)) return reply(res, 403, 'Local origin required.');
      const scope = authorize(req.headers.authorization);
      if (!scope) return reply(res, 401, 'Bridge authentication required.');
      if (req.url !== '/mcp') return reply(res, 404, 'Endpoint not found.');
      if (req.method !== 'POST') return reply(res, 405, 'POST required.');
      if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return reply(res, 415, 'JSON required.');
      const length = req.headers['content-length'];
      if (length && (!/^\d+$/.test(length) || Number(length) > MAX_REQUEST_BYTES)) return reply(res, 413, 'Request too large.');
      // Synthetic internal principal only. Never forward this bridge bearer to providers.
      req.auth = { token: '', clientId: 'bridge-local', scopes: [`bridge:${scope}`] };
      await dispatch(req, res);
    } catch {
      if (!res.headersSent) reply(res, 500, 'Bridge transport failed.');
      else res.end();
    }
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.keepAliveTimeout = 5_000;
  const listen = server.listen.bind(server);
  server.listen = (...args) => {
    let requested = port, callback;
    if (typeof args[0] === 'number') requested = args[0];
    else if (args[0] && typeof args[0] === 'object') {
      if (args[0].path || (args[0].host && args[0].host !== '127.0.0.1')) throw new Error('Bridge must bind to IPv4 loopback.');
      requested = args[0].port ?? port;
    } else if (args[0] !== undefined && typeof args[0] !== 'function') throw new Error('Invalid bridge listener.');
    if (typeof args[1] === 'string' && args[1] !== '127.0.0.1') throw new Error('Bridge must bind to IPv4 loopback.');
    callback = args.find(arg => typeof arg === 'function');
    if (!Number.isInteger(requested) || requested < 0 || requested > 65535) throw new Error('Invalid bridge port.');
    return listen(requested, '127.0.0.1', callback);
  };
  server.once('close', () => { void handler.close(); });
  return server;
}

/** Stdio clients are authenticated by the OS process owner and inherited pipe. */
export function startStdio({ service, scope = 'read' }) {
  if (!['read', 'operate'].includes(scope)) throw new Error('Invalid bridge scope.');
  return serveStdio(() => createMcpServer({ service, scope }), {
    transport: new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: MAX_REQUEST_BYTES }),
    maxSubscriptions: 0,
    onerror: () => process.stderr.write('Bridge MCP transport error.\n'),
  });
}
