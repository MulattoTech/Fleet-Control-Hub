import { createHash, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';

const TOKEN_PATTERN = /^[A-Za-z0-9._~+\/-]+=*$/;

function loadToken(file) {
  if (typeof file !== 'string' || !file) throw new Error('A bridge credential file is required.');
  let stat, token;
  try {
    stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 4096) throw new Error();
    if (process.platform !== 'win32' && (stat.mode & 0o077)) throw new Error();
    token = readFileSync(file, 'utf8').trim();
  } catch {
    throw new Error('Bridge credential must be a private regular file.');
  }
  if (Buffer.byteLength(token) < 32 || !TOKEN_PATTERN.test(token)) {
    throw new Error('Bridge credential must contain at least 32 bytes of bearer-token text.');
  }
  return createHash('sha256').update(token).digest();
}

/** Tokens belong only to this bridge. They are never passed to provider adapters. */
export function createTokenAuthorizer({ tokenFile, readTokenFile }) {
  const operate = loadToken(tokenFile);
  const read = readTokenFile ? loadToken(readTokenFile) : null;
  if (read && timingSafeEqual(operate, read)) throw new Error('Read and operate credentials must differ.');
  return authorization => {
    if (typeof authorization !== 'string' || authorization.length > 4096) return null;
    const match = /^Bearer ([A-Za-z0-9._~+\/-]+=*)$/i.exec(authorization);
    if (!match) return null;
    const digest = createHash('sha256').update(match[1]).digest();
    const isOperate = timingSafeEqual(digest, operate);
    const isRead = read ? timingSafeEqual(digest, read) : false;
    return isOperate ? 'operate' : isRead ? 'read' : null;
  };
}

/** Validate exact local authority before authentication or any provider activity. */
export function checkLocalRequest(request, port) {
  const allowedHosts = [`127.0.0.1:${port}`, `localhost:${port}`];
  if (!allowedHosts.includes(request.headers.host)) return false;
  const origin = request.headers.origin;
  if (origin !== undefined && !allowedHosts.map(host => `http://${host}`).includes(origin)) return false;
  if (request.headers['sec-fetch-site'] === 'cross-site') return false;
  // Proxy headers cannot turn this loopback-only server into a remote endpoint.
  if (request.headers.forwarded || request.headers['x-forwarded-host']) return false;
  return true;
}

/** Do not return native command errors or credentials through the MCP boundary. */
export function safeToolFailure(error) {
  const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code)
    ? error.code : 'BRIDGE_OPERATION_FAILED';
  return { status: 'error', error: { code, reason: 'The bridge could not complete this operation. Inspect its local receipt for details.' } };
}

export function redactToolResult(value, depth = 0) {
  if (depth > 32) return '[DEPTH_LIMIT]';
  if (typeof value === 'string') {
    return value
      .replace(/\bBearer\s+[A-Za-z0-9._~+\/-]+=*/gi, 'Bearer [REDACTED]')
      .replace(/\b(?:sk-(?:proj-)?|gh[pousr]_)[A-Za-z0-9_-]{16,}\b/g, '[REDACTED]');
  }
  if (Array.isArray(value)) return value.map(item => redactToolResult(item, depth + 1));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = /^(?:token|bearer|accessToken|access_token|refreshToken|refresh_token|authToken|apiKey|api_key|password|secret|clientSecret|client_secret|authorization|privateKey|OPENAI_API_KEY|CODEX_API_KEY)$/i.test(key)
        ? '[REDACTED]' : redactToolResult(item, depth + 1);
    }
    return out;
  }
  return value ?? null;
}
