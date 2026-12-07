import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { resolve, join } from 'node:path';

export class StoreError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'StoreError';
    this.code = code;
  }
}

const now = () => new Date().toISOString();
const parse = row => row ? JSON.parse(row.document) : undefined;

function processAlive(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code !== 'ESRCH'; }
}

/** Durable control state. Worker reservations deliberately have no expiration. */
export class BridgeStore {
  constructor(stateDir, { pilotLimit = 2 } = {}) {
    if (!Number.isInteger(pilotLimit) || pilotLimit < 1 || pilotLimit > 2) {
      throw new StoreError('PILOT_LIMIT_INVALID', 'This bridge is limited to one or two pilot workers.');
    }
    this.stateDir = resolve(stateDir);
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    this.path = join(this.stateDir, 'bridge.sqlite');
    this.db = new DatabaseSync(this.path);
    try { chmodSync(this.path, 0o600); } catch (error) { if (process.platform !== 'win32') throw error; }
    this.db.exec(`
      PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = FULL;
      PRAGMA foreign_keys = ON;
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS plans (
        id TEXT PRIMARY KEY, document TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS operations (
        id TEXT PRIMARY KEY, payload_hash TEXT NOT NULL, kind TEXT NOT NULL,
        document TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS pilot_workers (
        worker_key TEXT PRIMARY KEY, first_operation_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        FOREIGN KEY(first_operation_id) REFERENCES operations(id)
      );
      CREATE TABLE IF NOT EXISTS ownership (
        resource_key TEXT PRIMARY KEY, worker_key TEXT NOT NULL,
        operation_id TEXT NOT NULL, released INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        FOREIGN KEY(operation_id) REFERENCES operations(id)
      );
      CREATE TABLE IF NOT EXISTS execution_locks (
        operation_id TEXT PRIMARY KEY, executor_id TEXT NOT NULL,
        pid INTEGER NOT NULL, acquired_at TEXT NOT NULL,
        FOREIGN KEY(operation_id) REFERENCES operations(id)
      );
      CREATE TABLE IF NOT EXISTS events (
        sequence INTEGER PRIMARY KEY AUTOINCREMENT,
        operation_id TEXT, event TEXT NOT NULL, document TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);
    this.transaction(() => {
      this.db.prepare('INSERT OR IGNORE INTO metadata (key, value) VALUES (?, ?)').run('schema_version', '1');
      const version = this.db.prepare('SELECT value FROM metadata WHERE key = ?').get('schema_version');
      if (version.value !== '1') throw new StoreError('SCHEMA_UNSUPPORTED', 'Unsupported bridge state schema.');
      this.db.prepare('INSERT OR IGNORE INTO metadata (key, value) VALUES (?, ?)').run('pilot_limit', String(pilotLimit));
      const persisted = Number(this.db.prepare('SELECT value FROM metadata WHERE key = ?').get('pilot_limit').value);
      if (pilotLimit > persisted) throw new StoreError('PILOT_LIMIT_INCREASE', 'A persisted pilot limit cannot be increased by reopening the bridge.');
      if (pilotLimit < persisted) this.db.prepare('UPDATE metadata SET value = ? WHERE key = ?').run(String(pilotLimit), 'pilot_limit');
      this.pilotLimit = Math.min(persisted, pilotLimit);
    });
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      if (result && typeof result.then === 'function') throw new StoreError('ASYNC_TRANSACTION', 'SQLite transactions must not contain asynchronous work.');
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  putPlan(plan) {
    this.db.prepare('INSERT OR IGNORE INTO plans (id, document, created_at) VALUES (?, ?, ?)')
      .run(plan.planId, JSON.stringify(plan), plan.createdAt);
    return this.getPlan(plan.planId);
  }

  getPlan(id) { return parse(this.db.prepare('SELECT document FROM plans WHERE id = ?').get(id)); }
  getOperation(id) { return parse(this.db.prepare('SELECT document FROM operations WHERE id = ?').get(id)); }

  createOperation(document, payloadHash) {
    return this.transaction(() => {
      const existing = this.db.prepare('SELECT payload_hash, document FROM operations WHERE id = ?').get(document.operationId);
      if (existing) {
        if (existing.payload_hash !== payloadHash) throw new StoreError('IDEMPOTENCY_CONFLICT', 'This operation ID already identifies a different request.');
        return { created: false, operation: parse(existing) };
      }
      const timestamp = now();
      const operation = { ...document, createdAt: timestamp, updatedAt: timestamp };
      this.db.prepare('INSERT INTO operations (id, payload_hash, kind, document, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(operation.operationId, payloadHash, operation.kind, JSON.stringify(operation), timestamp, timestamp);
      this._event(operation.operationId, 'operation_created', { kind: operation.kind, phase: operation.phase });
      return { created: true, operation };
    });
  }

  updateOperation(id, changes, event = 'operation_updated') {
    return this.transaction(() => {
      const current = this.getOperation(id);
      if (!current) throw new StoreError('OPERATION_NOT_FOUND', 'The requested operation does not exist.');
      const updated = { ...current, ...changes, operationId: id, createdAt: current.createdAt, updatedAt: now() };
      this.db.prepare('UPDATE operations SET document = ?, revision = revision + 1, updated_at = ? WHERE id = ?')
        .run(JSON.stringify(updated), updated.updatedAt, id);
      this._event(id, event, { state: updated.state, phase: updated.phase, pending: updated.pending?.action ?? null, errorCode: updated.error?.code ?? null });
      return updated;
    });
  }

  _event(id, event, document) {
    this.db.prepare('INSERT INTO events (operation_id, event, document, created_at) VALUES (?, ?, ?, ?)')
      .run(id ?? null, event, JSON.stringify(document), now());
  }

  /** A reservation is lifetime admission, not a lease. Rollback never refunds it. */
  reserve({ operationId, workerKey, resourceKeys }) {
    return this.transaction(() => {
      if (!this.getOperation(operationId)) throw new StoreError('OPERATION_NOT_FOUND', 'Reserve only a recorded operation.');
      const previous = this.db.prepare('SELECT worker_key FROM pilot_workers WHERE worker_key = ?').get(workerKey);
      const limit = Number(this.db.prepare('SELECT value FROM metadata WHERE key = ?').get('pilot_limit').value);
      const count = Number(this.db.prepare('SELECT count(*) AS n FROM pilot_workers').get().n);
      if (!previous && count >= limit) throw new StoreError('PILOT_LIMIT_REACHED', 'The lifetime two-worker pilot allowance is already reserved.');
      const keys = [...new Set([`worker:${workerKey}`, ...resourceKeys])].sort();
      for (const key of keys) {
        const owner = this.db.prepare('SELECT operation_id, released FROM ownership WHERE resource_key = ?').get(key);
        if (owner && !owner.released && owner.operation_id !== operationId) {
          throw new StoreError('OWNERSHIP_CONFLICT', 'A worker, worktree, or native session is already reserved by another operation.');
        }
      }
      const timestamp = now();
      this.db.prepare('INSERT OR IGNORE INTO pilot_workers (worker_key, first_operation_id, created_at) VALUES (?, ?, ?)')
        .run(workerKey, operationId, timestamp);
      const claim = this.db.prepare(`INSERT INTO ownership (resource_key, worker_key, operation_id, released, updated_at)
        VALUES (?, ?, ?, 0, ?) ON CONFLICT(resource_key) DO UPDATE SET
        worker_key = excluded.worker_key, operation_id = excluded.operation_id, released = 0, updated_at = excluded.updated_at`);
      for (const key of keys) claim.run(key, workerKey, operationId, timestamp);
      this._event(operationId, 'resources_reserved', { workerKey, resourceKeys: keys });
      return { workerKey, resourceKeys: keys, lifetimeWorkers: count + (previous ? 0 : 1), pilotLimit: limit };
    });
  }

  releaseOwnership(operationId) {
    return this.transaction(() => {
      this.db.prepare('UPDATE ownership SET released = 1, updated_at = ? WHERE operation_id = ?').run(now(), operationId);
      this._event(operationId, 'ownership_released', { lifetimeReservationRetained: true });
    });
  }

  acquireExecution(operationId, executorId) {
    return this.transaction(() => {
      const previous = this.db.prepare('SELECT * FROM execution_locks WHERE operation_id = ?').get(operationId);
      if (previous && previous.executor_id !== executorId && processAlive(previous.pid)) {
        return { acquired: false, reason: 'Another live bridge process is handling this operation.' };
      }
      const recovered = Boolean(previous && previous.executor_id !== executorId);
      this.db.prepare(`INSERT INTO execution_locks (operation_id, executor_id, pid, acquired_at)
        VALUES (?, ?, ?, ?) ON CONFLICT(operation_id) DO UPDATE SET
        executor_id = excluded.executor_id, pid = excluded.pid, acquired_at = excluded.acquired_at`)
        .run(operationId, executorId, process.pid, now());
      if (recovered) this._event(operationId, 'dead_executor_recovered', { previousPid: previous.pid });
      return { acquired: true, recovered };
    });
  }

  releaseExecution(operationId, executorId) {
    this.db.prepare('DELETE FROM execution_locks WHERE operation_id = ? AND executor_id = ?').run(operationId, executorId);
  }

  listPlans(limit = 100) {
    return this.db.prepare('SELECT document FROM plans ORDER BY created_at DESC LIMIT ?').all(limit).map(parse);
  }
  listOperations(limit = 100) {
    return this.db.prepare('SELECT document FROM operations ORDER BY updated_at DESC LIMIT ?').all(limit).map(parse);
  }
  reservations() {
    return this.db.prepare('SELECT worker_key AS workerKey, first_operation_id AS firstOperationId, created_at AS createdAt FROM pilot_workers ORDER BY created_at').all();
  }
  owners() {
    return this.db.prepare('SELECT resource_key AS resourceKey, worker_key AS workerKey, operation_id AS operationId, released, updated_at AS updatedAt FROM ownership ORDER BY resource_key').all();
  }
  events(operationId) {
    return this.db.prepare('SELECT sequence, event, document, created_at AS createdAt FROM events WHERE operation_id = ? ORDER BY sequence')
      .all(operationId).map(row => ({ ...row, document: JSON.parse(row.document) }));
  }
  close() { this.db.close(); }
}
