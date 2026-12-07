import { createHash, randomBytes } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k])]));
  return value;
}
export const digest = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(stable(value))).digest('hex');
export async function hashFile(file) { const h=createHash('sha256'); for await (const data of createReadStream(file)) h.update(data); return h.digest('hex'); }
export function bridgeError(code, message) { return Object.assign(new Error(message), {code}); }
export function safeId(value) { if(typeof value!=='string'||!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(value)) throw bridgeError('INVALID_ID','A valid configured identity is required.'); return value; }
export function pathKey(value) { return /^[A-Za-z]:[\\/]/.test(value) ? path.win32.normalize(value).replaceAll('\\','/').toLowerCase() : path.resolve(value); }
export async function atomicJson(file, value) {
  await mkdir(path.dirname(file), {recursive:true,mode:0o700});
  const temp=file+'.'+randomBytes(8).toString('hex')+'.tmp';
  await writeFile(temp,JSON.stringify(value,null,2)+'\n',{mode:0o600,flag:'wx'});
  await rename(temp,file);
}
export async function readJson(file) { return JSON.parse(await readFile(file,'utf8')); }
export function redact(value) {
  if (typeof value==='string') return value.replace(/\bsk-[A-Za-z0-9_-]{12,}\b/g,'[REDACTED]').replace(/Bearer\s+[^\s"']+/gi,'Bearer [REDACTED]');
  if(Array.isArray(value))return value.map(redact);
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).map(([k,v])=>[k,/(?:api.?key|access.?token|refresh.?token|password|secret|credential|capability.?verifier|auth.?token)/i.test(k)?'[REDACTED]':redact(v)]));
  return value;
}
