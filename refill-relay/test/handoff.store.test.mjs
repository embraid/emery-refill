import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { DatabaseSync } from 'node:sqlite';
import {
  STATUS_LABELS,
  EVENT_TYPES,
  initDatabase,
  initSchema,
  seedSyntheticFixtures,
  handoffRenewal,
} from '../store.mjs';

const STORE_URL = new URL('../store.mjs', import.meta.url).href;
const actor = { id: 'pharmacy-cedar', role: 'pharmacy' };
const renewalId = 'ending-b-renewal';

function freshDb() {
  const dir = mkdtempSync(join(tmpdir(), 'refill-relay-handoff-'));
  const dbPath = join(dir, 'handoff.sqlite');
  const db = initDatabase(dbPath);
  seedSyntheticFixtures(dbPath);
  db.close();
  return { dir, dbPath };
}

function snapshot(dbPath) {
  return snapshotRenewal(dbPath, renewalId);
}

function snapshotRenewal(dbPath, id) {
  const db = initDatabase(dbPath);
  try {
    return {
      renewal: db.prepare('SELECT * FROM renewals WHERE id = ?').get(id),
      prescription: db.prepare('SELECT * FROM prescriptions WHERE id = ?').get(id === renewalId ? 'ending-b-rx' : 'ending-a-rx'),
      events: db.prepare('SELECT * FROM renewal_events WHERE renewal_id = ? ORDER BY id').all(id),
    };
  } finally {
    db.close();
  }
}

test('handoff: assignment, state, and submitted version required; denials and stale request do not write', () => {
  const { dir, dbPath } = freshDb();
  try {
    const before = snapshot(dbPath);
    for (const [label, identity, id, version] of [
      ['wrong role', { id: 'ending-b-prescriber', role: 'prescriber' }, renewalId, 1],
      ['unassigned pharmacist', { id: 'pharmacy-dunmore', role: 'pharmacy' }, renewalId, 1],
      ['unknown renewal', actor, 'unknown-renewal', 1],
      ['stale version', actor, renewalId, 0],
      ['boolean version', actor, renewalId, true],
      ['array version', actor, renewalId, [1]],
      ['non-canonical version string', actor, renewalId, ' 1 '],
    ]) {
      const result = handoffRenewal(dbPath, identity, id, version);
      assert.equal(result.ok, false, label);
      assert.deepEqual(snapshot(dbPath), before, `${label}: all relevant durable data unchanged`);
    }

    const db = initDatabase(dbPath);
    try {
      db.prepare('UPDATE renewals SET status = ? WHERE id = ?').run(STATUS_LABELS.AWAITING_PRESCRIBER, renewalId);
    } finally { db.close(); }
    const wrongState = snapshot(dbPath);
    const result = handoffRenewal(dbPath, actor, renewalId, 1);
    assert.equal(result.code, 'ineligible-renewal');
    assert.deepEqual(snapshot(dbPath), wrongState, 'already transitioned without canonical handoff event makes no changes');

    const finalStateBefore = snapshotRenewal(dbPath, 'ending-a-renewal');
    const finalState = handoffRenewal(dbPath, actor, 'ending-a-renewal', 1);
    assert.equal(finalState.code, 'ineligible-renewal');
    assert.deepEqual(snapshotRenewal(dbPath, 'ending-a-renewal'), finalStateBefore, 'terminal state is not mutated');

    // The schema requires a non-NULL assignment column, but an empty value
    // is still an unassigned case and must not pass store eligibility.
    const unassigned = initDatabase(dbPath);
    try {
      unassigned.prepare('UPDATE renewals SET status = ?, prescriber_id = ? WHERE id = ?')
        .run(STATUS_LABELS.SENT_TO_PHARMACY, '', renewalId);
    } finally { unassigned.close(); }
    const noPrescriberBefore = snapshot(dbPath);
    const noPrescriber = handoffRenewal(dbPath, actor, renewalId, 1);
    assert.equal(noPrescriber.code, 'ineligible-renewal');
    assert.deepEqual(snapshot(dbPath), noPrescriberBefore, 'missing assigned prescriber leaves durable state unchanged');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handoff: commits one canonical event and preserves separate prescriber assignment and clinical/refill fields; replay is stable', () => {
  const { dir, dbPath } = freshDb();
  try {
    const before = snapshot(dbPath);
    const result = handoffRenewal(dbPath, actor, renewalId, 1);
    assert.equal(result.ok, true);
    assert.equal(result.code, 'handed-off');
    assert.equal(result.renewal.status, STATUS_LABELS.AWAITING_PRESCRIBER);
    assert.equal(result.renewal.next_actor, 'prescriber');
    assert.equal(result.renewal.prescriber_id, before.renewal.prescriber_id);
    assert.equal(result.renewal.version, before.renewal.version + 1);
    assert.equal(result.renewal.handoff_at, result.handoff.occurred_at);
    assert.equal(result.handoff.actor_role, 'pharmacy');
    assert.equal(result.handoff.actor_id, actor.id);
    assert.ok(Number.isFinite(Date.parse(result.renewal.handoff_at)));
    assert.equal(result.renewal.decided_at, before.renewal.decided_at);
    assert.equal(result.renewal.granted_refills, before.renewal.granted_refills);
    assert.equal(snapshot(dbPath).prescription.refills_remaining, before.prescription.refills_remaining);

    const saved = snapshot(dbPath);
    assert.equal(saved.events.length, 1);
    assert.equal(saved.events[0].event_type, EVENT_TYPES.HANDOFF);
    assert.equal(saved.events[0].actor_role, 'pharmacy');
    assert.equal(saved.events[0].actor_id, actor.id);
    assert.equal(saved.events[0].occurred_at, saved.renewal.handoff_at);

    const replay = handoffRenewal(dbPath, actor, renewalId, 1);
    assert.equal(replay.ok, true);
    assert.equal(replay.code, 'already-handed-off');
    assert.deepEqual(replay.renewal, result.renewal);
    assert.deepEqual(replay.handoff, result.handoff);
    assert.deepEqual(snapshot(dbPath), saved, 'replay leaves renewal, event, and refill state unchanged');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handoff: a database trigger fails event insert after renewal update; transaction rolls back and a later handoff recovers', () => {
  const { dir, dbPath } = freshDb();
  try {
    const before = snapshot(dbPath);
    const db = initDatabase(dbPath);
    try {
      // Test-only database fixture: force a real SQL failure after the
      // production renewal UPDATE has succeeded, without adding a hook/API.
      db.exec(`CREATE TRIGGER reject_test_handoff BEFORE INSERT ON renewal_events
        WHEN NEW.event_type = 'handoff'
        BEGIN SELECT RAISE(ABORT, 'synthetic event persistence failure'); END`);
    } finally { db.close(); }

    const failed = handoffRenewal(dbPath, actor, renewalId, 1);
    assert.equal(failed.ok, false);
    assert.equal(failed.code, 'handoff-save-failed');
    assert.equal(failed.recoverable, true);
    assert.deepEqual(snapshot(dbPath), before, 'both attempted transition and event are rolled back');

    const clean = initDatabase(dbPath);
    try { clean.exec('DROP TRIGGER reject_test_handoff'); } finally { clean.close(); }
    const recovered = handoffRenewal(dbPath, actor, renewalId, 1);
    assert.equal(recovered.ok, true);
    assert.equal(snapshot(dbPath).events.length, 1);
    assert.equal(snapshot(dbPath).renewal.status, STATUS_LABELS.AWAITING_PRESCRIBER);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const COMPETING_HANDOFF_SOURCE = `
  import { parentPort, workerData } from 'node:worker_threads';
  import { DatabaseSync } from 'node:sqlite';
  const { handoffRenewal } = await import(workerData.storeUrl);
  const shared = new Int32Array(workerData.shared);
  const originalExec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function (sql) {
    if (/^BEGIN IMMEDIATE$/i.test(sql.trim())) {
      Atomics.add(shared, 0, 1);
      Atomics.notify(shared, 0);
      while (Atomics.load(shared, 1) === 0) Atomics.wait(shared, 1, 0, 1000);
    }
    return originalExec.call(this, sql);
  };
  const result = handoffRenewal(workerData.dbPath, workerData.actor, workerData.renewalId, '1');
  parentPort.postMessage(result);
`;

test('handoff: simultaneous valid submissions rendezvous at independent write boundaries and one replays the committed outcome', async () => {
  const { dir, dbPath } = freshDb();
  const sharedBuffer = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2);
  const shared = new Int32Array(sharedBuffer);
  const workers = [0, 1].map(() => new Worker(COMPETING_HANDOFF_SOURCE, {
    eval: true,
    workerData: { dbPath, storeUrl: STORE_URL, actor, renewalId, shared: sharedBuffer },
  }));
  try {
    const deadline = Date.now() + 5000;
    while (Atomics.load(shared, 0) < 2 && Date.now() < deadline) {
      Atomics.wait(shared, 0, Atomics.load(shared, 0), 100);
    }
    assert.equal(Atomics.load(shared, 0), 2, 'both independent workers reached BEGIN IMMEDIATE boundary');
    // Release both only after a bounded rendezvous proves overlapping submissions.
    Atomics.store(shared, 1, 1);
    Atomics.notify(shared, 1, 2);
    const results = await Promise.all(workers.map((worker) => new Promise((resolve, reject) => {
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', (code) => { if (code !== 0) reject(new Error(`handoff worker exited ${code}`)); });
    })));

    assert.equal(results.filter((result) => result.code === 'handed-off').length, 1);
    assert.equal(results.filter((result) => result.code === 'already-handed-off').length, 1);
    const first = results.find((result) => result.code === 'handed-off');
    const replay = results.find((result) => result.code === 'already-handed-off');
    assert.deepEqual(replay.renewal, first.renewal, 'competing authorized submission replays saved renewal outcome');
    assert.deepEqual(replay.handoff, first.handoff, 'replay preserves the first actor and timestamp');

    const saved = snapshot(dbPath);
    assert.equal(saved.renewal.status, STATUS_LABELS.AWAITING_PRESCRIBER);
    assert.equal(saved.renewal.next_actor, 'prescriber');
    assert.equal(saved.renewal.version, 2, 'one transition advances version exactly once');
    assert.equal(saved.renewal.handoff_at, first.renewal.handoff_at);
    assert.equal(saved.events.length, 1, 'exactly one canonical handoff event commits');
    assert.equal(saved.events[0].actor_id, first.handoff.actor_id);
    assert.equal(saved.events[0].occurred_at, first.handoff.occurred_at);
    assert.equal(saved.prescription.refills_remaining, 0);
  } finally {
    Atomics.store(shared, 1, 1);
    Atomics.notify(shared, 1, 2);
    await Promise.all(workers.map((worker) => worker.terminate()));
    rmSync(dir, { recursive: true, force: true });
  }
});

const HOLDER_SOURCE = `
  import { parentPort, workerData } from 'node:worker_threads';
  import { DatabaseSync } from 'node:sqlite';
  const db = new DatabaseSync(workerData.dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('BEGIN IMMEDIATE');
  db.prepare("INSERT INTO markers (key, value) VALUES ('handoff-contention-probe', 'uncommitted')").run();
  parentPort.postMessage({ type: 'locked' });
  parentPort.once('message', (m) => {
    if (m.type === 'release') {
      db.exec('ROLLBACK');
      db.close();
      parentPort.postMessage({ type: 'released' });
    }
  });
`;

const WAL_READER_SOURCE = `
  import { parentPort, workerData } from 'node:worker_threads';
  import { DatabaseSync } from 'node:sqlite';
  const db = new DatabaseSync(workerData.dbPath);
  const release = new Int32Array(workerData.release);
  const acknowledged = new Int32Array(workerData.acknowledged);
  db.exec('BEGIN');
  db.prepare('SELECT * FROM wal_probe').all();
  parentPort.postMessage({ type: 'reading' });
  Atomics.wait(release, 0, 0);
  db.exec('ROLLBACK');
  db.close();
  Atomics.store(acknowledged, 0, 1);
  Atomics.notify(acknowledged, 0);
  parentPort.postMessage({ type: 'released' });
`;

function createWalContentionDatabase() {
  const dir = mkdtempSync(join(tmpdir(), 'refill-relay-wal-init-'));
  const dbPath = join(dir, 'wal-init.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec('CREATE TABLE wal_probe (value TEXT)');
  db.close();
  return { dir, dbPath };
}

async function startWalReader(dbPath) {
  const release = new SharedArrayBuffer(4);
  const acknowledged = new SharedArrayBuffer(4);
  const worker = new Worker(WAL_READER_SOURCE, { eval: true, workerData: { dbPath, release, acknowledged } });
  await new Promise((resolve, reject) => {
    worker.once('message', (message) => message.type === 'reading' ? resolve() : reject(new Error('unexpected WAL reader message')));
    worker.once('error', reject);
  });
  return { worker, release, acknowledged };
}

function instrumentWalPragma({ releaseOnBusy = false, release, acknowledged } = {}) {
  let attempts = 0;
  let busyErrors = 0;
  let acknowledgementTimedOut = false;
  return {
    attempts: () => attempts,
    busyErrors: () => busyErrors,
    acknowledgementTimedOut: () => acknowledgementTimedOut,
    wrap(db) {
      return new Proxy(db, {
        get(target, property) {
          if (property === 'prepare') {
            return (sql) => {
              const statement = target.prepare(sql);
              if (!/^\s*PRAGMA\s+journal_mode\s*=\s*WAL\s*$/i.test(sql)) return statement;
              return {
                get(...getArgs) {
                  attempts += 1;
                  try { return statement.get(...getArgs); }
                  catch (error) {
                    if (/database is (?:locked|busy)|SQLITE_(?:BUSY|LOCKED)/i.test(String(error.message))) {
                      busyErrors += 1;
                      if (releaseOnBusy) {
                        const releaseCell = new Int32Array(release);
                        const acknowledgementCell = new Int32Array(acknowledged);
                        Atomics.store(releaseCell, 0, 1);
                        Atomics.notify(releaseCell, 0);
                        const deadline = Date.now() + 5000;
                        while (Atomics.load(acknowledgementCell, 0) === 0 && Date.now() < deadline) {
                          Atomics.wait(acknowledgementCell, 0, 0, Math.max(1, deadline - Date.now()));
                        }
                        if (Atomics.load(acknowledgementCell, 0) !== 1) {
                          acknowledgementTimedOut = true;
                        }
                      }
                    }
                    throw error;
                  }
                },
              };
            };
          }
          const value = Reflect.get(target, property, target);
          return typeof value === 'function' ? value.bind(target) : value;
        },
      });
    },
    restore() {},
  };
}

test('initSchema: independent WAL-mode contention recovers within its bounded retry budget', async () => {
  const { dir, dbPath } = createWalContentionDatabase();
  const { worker, release, acknowledged } = await startWalReader(dbPath);
  const probe = instrumentWalPragma({ releaseOnBusy: true, release, acknowledged });
  try {
    const db = new DatabaseSync(dbPath);
    try {
      initSchema(probe.wrap(db));
      assert.equal(probe.busyErrors(), 1, 'first WAL pragma attempt sees independent reader contention');
      assert.equal(probe.acknowledgementTimedOut(), false, 'reader acknowledged successful ROLLBACK and close before the original busy error propagated');
      assert.equal(Atomics.load(new Int32Array(acknowledged), 0), 1, 'independent reader published its close acknowledgement');
      assert.equal(probe.attempts(), 2, 'initialization succeeds on the first retry after release');
      assert.equal(String(db.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase(), 'wal');
      assert.equal(Number(db.prepare('PRAGMA foreign_keys').get().foreign_keys), 1,
        'existing foreign-key verification remains enabled');
      assert.ok(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'renewals'").get(),
        'schema initialization completes only after WAL is established');
    } finally { db.close(); }
  } finally {
    probe.restore();
    Atomics.store(new Int32Array(release), 0, 1);
    Atomics.notify(new Int32Array(release), 0);
    await worker.terminate();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('initSchema: independent sustained WAL-mode contention exhausts exactly ten attempts and fails closed', async () => {
  const { dir, dbPath } = createWalContentionDatabase();
  const { worker, release } = await startWalReader(dbPath);
  const probe = instrumentWalPragma();
  try {
    const db = new DatabaseSync(dbPath);
    const started = performance.now();
    try {
      assert.throws(() => initSchema(probe.wrap(db)), /database is locked|SQLITE_BUSY|SQLITE_LOCKED/i);
      const elapsedMs = performance.now() - started;
      assert.equal(probe.busyErrors(), 10, 'each bounded attempt observes independent-connection contention');
      assert.equal(probe.attempts(), 10, 'WAL initialization never exceeds ten attempts');
      assert.ok(elapsedMs >= 40, `measured fixed retry delays (${elapsedMs.toFixed(3)} ms)`);
      assert.equal(String(db.prepare('PRAGMA journal_mode').get().journal_mode).toLowerCase(), 'delete',
        'failed initialization does not claim or establish WAL');
      assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'renewals'").get(), undefined,
        'schema statements are not attempted after WAL contention exhaustion');
    } finally { db.close(); }
  } finally {
    probe.restore();
    Atomics.store(new Int32Array(release), 0, 1);
    Atomics.notify(new Int32Array(release), 0);
    await worker.terminate();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('handoff: independent SQLite writer contention is observed at a reproducible barrier then retries to commit', async () => {
  const { dir, dbPath } = freshDb();
  const worker = new Worker(HOLDER_SOURCE, { eval: true, workerData: { dbPath } });
  let sawLockError = false;
  try {
    await new Promise((resolve, reject) => {
      worker.once('message', (message) => message.type === 'locked' ? resolve() : reject(new Error('unexpected holder message')));
      worker.once('error', reject);
    });

    const originalExec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function (sql) {
      try {
        return originalExec.call(this, sql);
      } catch (error) {
        if (!sawLockError && /^BEGIN IMMEDIATE$/i.test(sql.trim()) && /database is locked|SQLITE_BUSY/i.test(error.message)) {
          sawLockError = true;
          worker.postMessage({ type: 'release' });
        }
        throw error;
      }
    };
    const started = performance.now();
    let result;
    try { result = handoffRenewal(dbPath, actor, renewalId, 1); }
    finally { DatabaseSync.prototype.exec = originalExec; }
    const elapsedMs = performance.now() - started;
    assert.equal(sawLockError, true, 'first transaction attempt measured a genuine independent-connection SQLite lock error');
    assert.equal(result.ok, true, 'store retries after holder releases');
    assert.ok(elapsedMs >= 0, `measured competing write duration (${elapsedMs.toFixed(3)} ms)`);
    console.log(`observed handoff write-lock contention: ${elapsedMs.toFixed(3)} ms (independent SQLite connection; barrier released after SQLITE_BUSY)`);
    assert.equal(snapshot(dbPath).events.length, 1);
    assert.equal(snapshot(dbPath).renewal.status, STATUS_LABELS.AWAITING_PRESCRIBER);
    const verify = initDatabase(dbPath);
    try {
      assert.equal(verify.prepare("SELECT COUNT(*) AS n FROM markers WHERE key = 'handoff-contention-probe'").get().n, 0,
        'competing writer released by rollback leaves no unrelated probe row');
    } finally { verify.close(); }
  } finally {
    try { worker.postMessage({ type: 'release' }); } catch { /* worker may have exited */ }
    await worker.terminate();
    rmSync(dir, { recursive: true, force: true });
  }
});
