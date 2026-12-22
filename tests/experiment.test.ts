import assert from 'node:assert/strict';
import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { atomicWrite, hash, readJson, readText } from '../src/evidence/files.js';
import { caseSchema, manifestSchema } from '../src/experiment/contracts.js';
import { experimentCommand } from '../src/experiment-cli.js';
import { runSampleExperiment, type SampleRunOptions } from '../src/orchestration/experiment.js';
import { StateStore } from '../src/persistence/store.js';
import { temporaryDirectory } from './helpers/fixtures.js';

// Deterministic unit-test fixture. The demonstration CLI never uses this generator.
const fixtureTest =
  'from eligibility import is_eligible\n\ndef test_minimum_boundary():\n    assert is_eligible(18) is True\n';
const source = readText('samples/eligibility/eligibility.py');
const existing = readText('samples/eligibility/test_eligibility.py');
function setup(
  t: TestContext,
  tests = existing,
  generated = fixtureTest,
): { options: SampleRunOptions; calls: () => number; sourceDirectory: string } {
  const root = temporaryDirectory(t);
  const sourceDirectory = join(root, 'target');
  mkdirSync(sourceDirectory);
  atomicWrite(join(sourceDirectory, 'eligibility.py'), source);
  atomicWrite(join(sourceDirectory, 'test_eligibility.py'), tests);
  let calls = 0;
  return {
    sourceDirectory,
    calls: () => calls,
    options: {
      runId: 'test-experiment',
      dataDir: join(root, 'evidence'),
      timeoutMs: 10000,
      test: {
        sourceDirectory,
        generator: () => {
          calls++;
          return Promise.resolve({ source: generated, origin: 'test-fixture', usage: {} });
        },
      },
    },
  };
}

await test('real Omega tool roles detect the survivor, independently kill it and retain a test-only patch', async (t) => {
  const { options, calls, sourceDirectory } = setup(t);
  const result = await runSampleExperiment(options);
  assert.equal(result.status, 'succeeded');
  assert.equal(result.verification?.outcome, 'verified');
  assert.equal(calls(), 1);
  assert.equal(result.verification.cases.length, 7);
  const manifest = readJson(join(result.directory, 'manifest.json'), manifestSchema);
  assert.equal(manifest.sourceHash, hash(source));
  assert.notEqual(manifest.mutatedHash, manifest.sourceHash);
  assert.equal(manifest.plan.mutated, source.replace('>=', '>'));
  for (const name of ['baseline-original', 'baseline-mutant']) {
    const evidence = readJson(join(result.directory, 'cases', `${name}.json`), caseSchema);
    assert.equal(evidence.command.exitCode, 0);
    assert.equal(evidence.report?.collected, 2);
  }
  const kill = readJson(join(result.directory, 'cases/generated-mutant.json'), caseSchema);
  assert.equal(kill.command.exitCode, 1);
  const failure = kill.report?.reports.find((item) => item.outcome === 'failed');
  assert.equal(failure?.exceptionType, 'AssertionError');
  assert.equal(failure.line, 4);
  for (let attempt = 1; attempt <= 3; attempt++) {
    assert.equal(
      readJson(
        join(result.directory, `cases/generated-original-${String(attempt)}.json`),
        caseSchema,
      ).command.exitCode,
      0,
    );
  }
  assert.equal(
    readJson(join(result.directory, 'cases/complete-original.json'), caseSchema).report?.collected,
    3,
  );
  const patch = readText(join(result.directory, 'test-only.patch'));
  assert.match(patch, /^--- \/dev\/null\n\+\+\+ b\/test_generated_boundary.py/);
  assert.equal(readText(join(sourceDirectory, 'eligibility.py')), source);
  assert.equal(readText(join(sourceDirectory, 'test_eligibility.py')), existing);
  assert.equal(existsSync(join(sourceDirectory, 'test_generated_boundary.py')), false);
  const before = readText(join(result.directory, 'verification.json'));
  const replay = await runSampleExperiment({ ...options, requireExisting: true });
  assert.equal(replay.resumed, true);
  assert.equal(calls(), 1);
  assert.equal(readText(join(result.directory, 'verification.json')), before);
  assert.equal(readText(join(result.directory, 'test-only.patch')), patch);
  const env = { NIGHTPROOF_DATA_DIR: options.dataDir };
  assert.equal(await experimentCommand(['patch', options.runId], env), patch);
  assert.match(await experimentCommand(['inspect', options.runId], env), /"outcome": "verified"/);
  await assert.rejects(experimentCommand(['resume', options.runId], env), /Run identity mismatch/);
  atomicWrite(join(result.directory, 'test-only.patch'), 'unauthorized production change');
  await assert.rejects(
    runSampleExperiment({ ...options, requireExisting: true }),
    /artifact integrity/,
  );
  await assert.rejects(experimentCommand(['patch', options.runId], env), /artifact integrity/);
  const store = new StateStore(join(options.dataDir, 'state.sqlite'));
  try {
    assert.equal(store.getRun(options.runId)?.status, 'succeeded');
    assert.equal(store.getExperiment(manifest.experimentId)?.mutation.status, 'killed');
    assert.equal(store.latestCheckpoint(options.runId)?.snapshot['phase'], 'finished');
    assert.match(readText(join(result.directory, 'omega-journal.jsonl')), /succeeded/);
  } finally {
    store.close();
  }
});

await test('already-detected mutations skip generation and retain no new patch', async (t) => {
  const fixture = setup(
    t,
    `${existing}\n\ndef test_boundary_already_present():\n    assert is_eligible(18)\n`,
  );
  const result = await runSampleExperiment(fixture.options);
  assert.equal(result.verification?.outcome, 'already-detected');
  assert.equal(result.verification.accepted, false);
  assert.equal(fixture.calls(), 0);
  assert.equal(existsSync(join(result.directory, 'test-only.patch')), false);
  assert.equal(
    (await runSampleExperiment(fixture.options)).verification?.outcome,
    'already-detected',
  );
  await assert.rejects(
    experimentCommand(['patch', fixture.options.runId], {
      NIGHTPROOF_DATA_DIR: fixture.options.dataDir,
    }),
    /No verified/,
  );
});

await test('baseline failures stop before any generation', async (t) => {
  const fixture = setup(t, `${existing}\n\ndef test_broken_baseline():\n    assert False\n`);
  await assert.rejects(runSampleExperiment(fixture.options), /Baseline original failed/);
  assert.equal(fixture.calls(), 0);
});

await test('CLI rejects invalid commands and configuration without executing a model', async () => {
  for (const args of [
    [],
    ['unknown', 'run'],
    ['run', '../escape'],
    ['inspect', 'run', '--pause-after=writer'],
    ['run', 'run', '--invalid'],
  ]) {
    await assert.rejects(experimentCommand(args, {}));
  }
  await assert.rejects(experimentCommand(['run', 'safe'], { NIGHTPROOF_WORKERS: '2' }), /WORKERS/);
});

await test('invalid or unrelated generated assertions are rejected without producing a patch', async (t) => {
  for (const generated of [
    fixtureTest.replace('is_eligible(18) is True', 'False'),
    'def broken(:\n',
  ]) {
    const fixture = setup(t, existing, generated);
    await assert.rejects(runSampleExperiment(fixture.options), /validate rejected/);
    assert.equal(fixture.calls(), 1);
    assert.equal(
      existsSync(join(fixture.options.dataDir, 'runs/test-experiment/test-only.patch')),
      false,
    );
  }
});

await test('resume after durable writer checkpoint reuses successful work and generation', async (t) => {
  const fixture = setup(t);
  const paused = await runSampleExperiment({ ...fixture.options, pauseAfter: 'writer' });
  assert.equal(paused.status, 'paused');
  assert.equal(fixture.calls(), 1);
  const baseline = readText(join(paused.directory, 'cases/baseline-original.json'));
  const completed = await runSampleExperiment({ ...fixture.options, requireExisting: true });
  assert.equal(completed.status, 'succeeded');
  assert.equal(fixture.calls(), 1);
  assert.equal(readText(join(paused.directory, 'cases/baseline-original.json')), baseline);
});

await test('source changes and path traversal are rejected before replay or generation', async (t) => {
  const fixture = setup(t);
  await assert.rejects(runSampleExperiment({ ...fixture.options, runId: '../escape' }), /Run ID/);
  await assert.rejects(
    runSampleExperiment({ ...fixture.options, requireExisting: true }),
    /No experiment/,
  );
  await assert.rejects(
    runSampleExperiment({ ...fixture.options, dataDir: fixture.sourceDirectory }),
    /inside the target/,
  );
  const linked = join(temporaryDirectory(t), 'linked-target');
  symlinkSync(fixture.sourceDirectory, linked);
  await assert.rejects(
    runSampleExperiment({ ...fixture.options, dataDir: linked }),
    /inside the target/,
  );
  await runSampleExperiment({ ...fixture.options, pauseAfter: 'planner' });
  atomicWrite(join(fixture.sourceDirectory, 'eligibility.py'), source.replace('>=', '>'));
  await assert.rejects(
    runSampleExperiment({ ...fixture.options, requireExisting: true }),
    /identity changed/,
  );
  assert.equal(fixture.calls(), 0);
});
