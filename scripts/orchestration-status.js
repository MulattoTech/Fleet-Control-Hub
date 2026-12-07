'use strict';

// Read-only companion. Do not import src/server or a native controller here:
// native controller initialization can change saved dispatch state.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const {createOrchestrationBridge} = require('../src/orchestration-bridge');

const publicRoot = path.join(__dirname, '..', 'public');
const files = {
  '/': ['orchestration.html', 'text/html; charset=utf-8'],
  '/orchestration/': ['orchestration.html', 'text/html; charset=utf-8'],
  '/orchestration.js': ['orchestration.js', 'text/javascript; charset=utf-8'],
  '/orchestration.css': ['orchestration.css', 'text/css; charset=utf-8']
};

function createReadOnlyStatusServer({bridge = createOrchestrationBridge(), port = 4331} = {}) {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('Invalid status port');
  const server = http.createServer({maxHeaderSize: 16384}, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-MTech-Orchestration-Status', 'read-only-v1');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'");
    function json(code, body) {
      res.writeHead(code, {'Content-Type': 'application/json; charset=utf-8'});
      res.end(JSON.stringify(body));
    }
    const currentPort = server.address()?.port;
    const allowedHosts = ['127.0.0.1:' + currentPort, 'localhost:' + currentPort];
    const host = req.headers.host;
    if (!allowedHosts.includes(host) || (req.headers.origin && req.headers.origin !== 'http://' + host) ||
        req.headers['sec-fetch-site'] === 'cross-site') return json(403, {error: 'Local same-origin request required'});
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return json(405, {error: 'This status service accepts GET only'});
    }
    let url;
    try { url = new URL(req.url, 'http://' + host); }
    catch { return json(400, {error: 'Invalid request'}); }
    if (url.search) return json(404, {error: 'Unknown status route'});
    if (url.pathname === '/orchestration') {
      res.writeHead(308, {Location: '/orchestration/'});
      return res.end();
    }
    if (url.pathname === '/fleet' || url.pathname === '/fleet/') {
      res.writeHead(302, {Location: 'http://127.0.0.1:4320/fleet/'});
      return res.end();
    }
    try {
      if (url.pathname === '/api/orchestration/status') {
        const status = await bridge.status();
        return json(status.available ? 200 : 503, status);
      }
      const file = files[url.pathname];
      if (!file) return json(404, {error: 'Unknown status route'});
      res.writeHead(200, {'Content-Type': file[1]});
      res.end(fs.readFileSync(path.join(publicRoot, file[0])));
    } catch {
      if (!res.headersSent) return json(503, {error: 'Orchestration status is unavailable'});
      res.end();
    }
  });
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.keepAliveTimeout = 5000;
  const listen = server.listen.bind(server);
  server.listen = (...args) => {
    let requested = port;
    const callback = args.find(value => typeof value === 'function');
    if (typeof args[0] === 'number') requested = args[0];
    else if (args[0] && typeof args[0] === 'object') {
      if (args[0].path || (args[0].host && args[0].host !== '127.0.0.1')) throw Error('Status service must bind to IPv4 loopback');
      requested = args[0].port ?? port;
    } else if (args[0] !== undefined && typeof args[0] !== 'function') throw Error('Invalid listener');
    if (typeof args[1] === 'string' && args[1] !== '127.0.0.1') throw Error('Status service must bind to IPv4 loopback');
    if (!Number.isInteger(requested) || requested < 0 || requested > 65535) throw Error('Invalid listener port');
    return listen(requested, '127.0.0.1', callback);
  };
  return server;
}

if (require.main === module) {
  const port = Number(process.env.MTECH_BRIDGE_STATUS_PORT || 4331);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw Error('Invalid status port');
  const server = createReadOnlyStatusServer({port});
  server.on('error', () => { process.stderr.write('Read-only orchestration status could not start.\n'); process.exitCode = 1; });
  server.listen(() => process.stdout.write('Read-only orchestration status on http://127.0.0.1:' + port + '/\n'));
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close());
}

module.exports = {createReadOnlyStatusServer};
