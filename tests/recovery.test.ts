import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { StateStore } from '../src/persistence/store.js';
import { runFoundation, WORKFLOW_VERSION } from '../src/orchestration/foundation.js';
import { testEnvironment } from '../src/execution/environment.js';
import { sampleRun, temporaryDirectory, progress } from './helpers/fixtures.js';

await test('genuine Omega runs two roles, persists handoff and replays a completed run without calls', async (t) => {
  const store = new StateStore(join(temporaryDirectory(t), 'state.sqlite'));
  t.after(() => {
    store.close();
  });
  store.createRun(sampleRun());
  const result = await runFoundation(store, 'run-1');
  assert.equal(result.status, 'succeeded');
  assert.equal(result.modelCalls, 2);
  assert.equal(result.checkpointSequence, 5);
  const snapshot = store.latestCheckpoint('run-1');
  assert.equal(snapshot?.snapshot['phase'], 'finished');
  assert.deepEqual(snapshot.snapshot['completedNodeIds'], ['input', 'analyse', 'review', 'result']);
  const replay = await runFoundation(store, 'run-1');
  assert.equal(replay.modelCalls, 0);
  assert.equal(store.listEvents('run-1').length, 5);
});

await test('pause then reopen resumes only the unfinished reviewer', async (t) => {
  const path = join(temporaryDirectory(t), 'state.sqlite');
  let store = new StateStore(path);
  store.createRun(sampleRun());
  assert.equal(
    (await runFoundation(store, 'run-1', { pauseAfterAnalysis: true })).status,
    'paused',
  );
  store.close();
  store = new StateStore(path);
  t.after(() => {
    store.close();
  });
  const resumed = await runFoundation(store, 'run-1');
  assert.equal(resumed.modelCalls, 1);
  assert.equal(resumed.resumed, true);
  assert.equal(resumed.status, 'succeeded');
});

await test(
  'SIGKILL in a separate process recovers durable progress without repeating analysis',
  { timeout: 20000 },
  async (t) => {
    const dir = temporaryDirectory(t);
    const path = join(dir, 'state.sqlite');
    let store = new StateStore(path);
    store.createRun(sampleRun());
    store.close();
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', resolve('tests/helpers/crash-worker.ts'), path],
      {
        env: testEnvironment(dir),
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      },
    );
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });
    const exit = once(child, 'exit');
    await new Promise<void>((resolveReady, reject) => {
      const timer = setTimeout(() => {
        reject(new Error('Crash fixture did not reach durable analysis'));
      }, 15000);
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('exit', () => {
        clearTimeout(timer);
        reject(new Error('Crash fixture exited before handshake'));
      });
      child.once('message', (message) => {
        clearTimeout(timer);
        if (message === 'analysis-durable') resolveReady();
        else reject(new Error('Unexpected crash fixture handshake'));
      });
    });
    assert.equal(child.kill('SIGKILL'), true);
    const exitResult: unknown = await exit;
    assert.deepEqual(exitResult, [null, 'SIGKILL']);
    store = new StateStore(path);
    t.after(() => {
      store.close();
    });
    assert.equal(store.getRun('run-1')?.status, 'running');
    assert.equal(store.latestCheckpoint('run-1')?.sequence, 2);
    const resumed = await runFoundation(store, 'run-1');
    assert.equal(resumed.status, 'succeeded');
    assert.equal(resumed.modelCalls, 1);
  },
);

await test('checkpoint callback failure fails closed and a fresh invocation can recover', async (t) => {
  const store = new StateStore(':memory:');
  t.after(() => {
    store.close();
  });
  store.createRun(sampleRun());
  await assert.rejects(
    runFoundation(store, 'run-1', {
      onCheckpoint: () => {
        throw new Error('storage unavailable');
      },
    }),
  );
  assert.equal(store.getRun('run-1')?.status, 'failed');
  assert.equal((await runFoundation(store, 'run-1')).status, 'succeeded');
});

await test('invalid, incompatible and non-sample runs never start the fixture workflow', async (t) => {
  const store = new StateStore(':memory:');
  t.after(() => {
    store.close();
  });
  await assert.rejects(runFoundation(store, 'missing'), /existing offline sample/);
  store.createRun({ ...sampleRun('live'), mode: 'live' });
  await assert.rejects(runFoundation(store, 'live'), /existing offline sample/);
  store.createRun(sampleRun());
  const [checkpoint, event] = progress();
  store.recordProgress(checkpoint, event);
  await assert.rejects(runFoundation(store, 'run-1'), /Incompatible/);
  store.createRun(sampleRun('corrupt'));
  const [corrupt, corruptEvent] = progress('bad-checkpoint', 'corrupt');
  store.recordProgress({ ...corrupt, workflowVersion: WORKFLOW_VERSION }, corruptEvent);
  await assert.rejects(runFoundation(store, 'corrupt'));
  assert.equal(store.getRun('corrupt')?.status, 'pending');
});
