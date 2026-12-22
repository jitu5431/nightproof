import assert from 'node:assert/strict';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { StateStore } from '../src/persistence/store.js';
import { experiment, progress, sampleRun, temporaryDirectory } from './helpers/fixtures.js';

await test('runs and experiments survive closing and reopening SQLite', (t) => {
  const path = join(temporaryDirectory(t), 'state.sqlite');
  let store = new StateStore(path);
  store.createRun(sampleRun());
  store.saveExperiment(experiment());
  store.setRunStatus('run-1', 'running');
  store.saveExperiment({ ...experiment(), attempts: 1, status: 'running' });
  store.close();
  store = new StateStore(path);
  t.after(() => {
    store.close();
  });
  assert.equal(store.getRun('run-1')?.status, 'running');
  assert.equal(store.getExperiment('experiment-1')?.attempts, 1);
  assert.equal(store.listExperiments('run-1').length, 1);
  assert.equal(store.getRun('missing'), undefined);
  assert.equal(store.getExperiment('missing'), undefined);
  assert.deepEqual(store.listExperiments('missing'), []);
});

await test('foreign keys, validated data and immutable identities protect stored state', (t) => {
  const store = new StateStore(':memory:');
  t.after(() => {
    store.close();
  });
  assert.throws(() => {
    store.saveExperiment(experiment());
  }, /FOREIGN KEY/);
  assert.throws(() => {
    store.createRun({ ...sampleRun(), status: 'succeeded' });
  }, /pending/);
  store.createRun(sampleRun());
  assert.throws(() => {
    store.createRun(sampleRun());
  }, /UNIQUE/);
  assert.throws(() => {
    store.createRun({ ...sampleRun('bad'), createdAt: 'not-a-date' });
  });
  assert.throws(() => {
    store.saveExperiment({ ...experiment(), attempts: -1 });
  });
  store.saveExperiment(experiment());
  assert.throws(() => {
    store.saveExperiment({ ...experiment('other-run') });
  }, /identity/);
  assert.throws(() => {
    store.setRunStatus('missing', 'running');
  }, /not found/);
  assert.throws(() => {
    store.setRunStatus('run-1', 'succeeded');
  }, /transition/);
  store.setRunStatus('run-1', 'running');
  store.setRunStatus('run-1', 'paused');
  store.setRunStatus('run-1', 'running');
  store.setRunStatus('run-1', 'failed');
  store.setRunStatus('run-1', 'running');
  store.setRunStatus('run-1', 'succeeded');
  assert.throws(() => {
    store.setRunStatus('run-1', 'running');
  }, /transition/);
});

await test('checkpoint and event commit together and exact replay is idempotent', (t) => {
  const path = join(temporaryDirectory(t), 'state.sqlite');
  let store = new StateStore(path);
  store.createRun(sampleRun());
  assert.equal(store.latestCheckpoint('run-1'), undefined);
  const [checkpoint, event] = progress();
  const first = store.recordProgress(checkpoint, event);
  assert.equal(first.sequence, 1);
  assert.deepEqual(store.recordProgress(checkpoint, event), first);
  assert.equal(store.listEvents('run-1').length, 1);
  assert.throws(
    () => store.recordProgress({ ...checkpoint, snapshot: { changed: true } }, event),
    /Conflicting/,
  );
  assert.throws(() => store.recordProgress(checkpoint, { ...event, runId: 'other' }), /mismatch/);
  // The checkpoint insert succeeds, but a duplicate event must roll back the entire transaction.
  assert.throws(() => store.recordProgress({ ...checkpoint, id: 'checkpoint-2' }, event), /UNIQUE/);
  assert.equal(store.latestCheckpoint('run-1')?.id, 'checkpoint-1');
  store.recordProgress(...progress('checkpoint-3'));
  store.close();
  store = new StateStore(path);
  t.after(() => {
    store.close();
  });
  assert.equal(store.latestCheckpoint('run-1')?.sequence, 2);
  assert.equal(store.listEvents('run-1').length, 2);
});

await test('unsupported schema and corrupted stored data are rejected rather than reset', (t) => {
  const path = join(temporaryDirectory(t), 'state.sqlite');
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA user_version=99');
  assert.throws(() => new StateStore(path), /Unsupported/);
  raw.exec('PRAGMA user_version=0');
  const store = new StateStore(path);
  t.after(() => {
    store.close();
    raw.close();
  });
  store.createRun(sampleRun());
  raw.prepare('UPDATE runs SET document=? WHERE id=?').run('{}', 'run-1');
  assert.throws(() => store.getRun('run-1'));
});
