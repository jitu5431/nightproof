import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { atomicWrite, readJson, readText, writeJson } from '../src/evidence/files.js';
import { testEnvironment } from '../src/execution/environment.js';
import type { CommandResult } from '../src/execution/process.js';
import { PYTHON } from '../src/experiment/python.js';
import { tirionPrompt, type PromptGenerator } from '../src/integrations/tirion.js';
import { runTarget, type TargetRunOptions } from '../src/orchestration/target.js';
import { StateStore } from '../src/persistence/store.js';
import { targetCommand } from '../src/target-cli.js';
import { dependencyProblems, digestTree, PinnedTarget } from '../src/target/checkout.js';
import { loadTargetConfig, targetConfigSchema, type TargetConfig } from '../src/target/config.js';
import { baselineSchema, targetManifestSchema } from '../src/target/contracts.js';
import { temporaryDirectory } from './helpers/fixtures.js';
import { EXISTING, GOOD_TEST, scripted, targetFixture } from './helpers/target-fixture.js';

async function prepare(
  t: TestContext,
  generator: PromptGenerator = scripted().generate,
  change: Partial<TargetConfig> = {},
  tests = EXISTING,
): Promise<TargetRunOptions & { dataDir: string; test: NonNullable<TargetRunOptions['test']> }> {
  const root = temporaryDirectory(t);
  const dataDir = join(root, 'data');
  const config = { ...targetFixture(root, tests), ...change };
  await new PinnedTarget(config, dataDir, PYTHON).setup('/usr/bin:/bin');
  return {
    runId: 'target-run',
    dataDir,
    start: { target: 'mini', request: { mode: 'investigate' } },
    test: { config, python: PYTHON, generator },
  };
}
const resumed = (options: TargetRunOptions): TargetRunOptions => {
  const rest = { ...options };
  delete rest.start;
  return rest;
};

await test('a survivor gets a rejected then an accepted test, and a killed mutant gets no model call', async (t) => {
  const weak = GOOD_TEST.replace('clamp(5, 2, 2) == 2', 'clamp(5, 1, 2) == 2');
  const model = scripted(weak, GOOD_TEST);
  const options = await prepare(t, model.generate);
  const outcome = await runTarget(options);
  const { summary, directory } = outcome;
  assert.deepEqual(summary.outcomes, { killed: 1, survived: 1, uncertain: 0, invalid: 0 });
  const killed = summary.results.find((item) => item.outcome === 'killed');
  assert.equal(killed?.executions, 2);
  assert.ok(killed.killedBy.some((item) => item.testId === 'tests/test_limits.py::test_clamp'));
  assert.deepEqual(
    summary.verdicts.map((item) => [item.attempt, item.accepted]),
    [
      [1, false],
      [2, true],
    ],
  );
  assert.equal(summary.modelCalls.length, 2);
  assert.equal(summary.survivorCyclesMs.length, 1);
  assert.match(
    model.prompts[0] ?? '',
    /Equal bounds are valid[\s\S]*def clamp[\s\S]*def test_clamp/,
  );
  assert.match(model.prompts[1] ?? '', /REJECTED: it does not fail/);
  assert.deepEqual(outcome.consistency, { experiments: 2, patches: 1, interruptedAndRetried: [] });

  const [patchName] = readdirSync(join(directory, 'patches'));
  assert.ok(patchName);
  const patch = readText(join(directory, 'patches', patchName));
  assert.match(patch, /^--- \/dev\/null\n\+\+\+ b\/tests\/test_nightproof_[0-9a-f]{12}\.py\n/);
  assert.match(readText(join(directory, 'LICENSE.mini')), /Fixture licence/);
  const baseline = readJson(join(directory, 'baseline.json'), baselineSchema);
  assert.deepEqual(baseline.counts, { passed: 3, failed: 0, skipped: 1, incomplete: 0 });
  assert.equal(baseline.durationsMs.length, 2);
  assert.equal(baseline.imports['mini.limits'], 'mini/limits.py');
  assert.deepEqual(readdirSync(join(directory, 'work')), []);

  const replay = await runTarget(resumed(options));
  assert.equal(replay.resumed, true);
  assert.deepEqual(replay.summary, summary);
  assert.equal(model.prompts.length, 2);
  await assert.rejects(runTarget(options), /already exists/);
  await assert.rejects(runTarget({ ...resumed(options), runId: 'absent' }), /No such run/);

  const env = { NIGHTPROOF_DATA_DIR: options.dataDir };
  assert.match(await targetCommand(['inspect', 'target-run'], env), /real-third-party-target/);
  await assert.rejects(targetCommand(['project', 'target-run', 'target-run'], env), /benchmark/);
  atomicWrite(join(directory, 'patches', patchName), 'tampered');
  await assert.rejects(targetCommand(['inspect', 'target-run'], env), /verdicts disagree/);
  atomicWrite(join(directory, 'patches', patchName), patch);
  const store = new StateStore(join(options.dataDir, 'state.sqlite'));
  t.after(() => {
    store.close();
  });
  const [experiment] = store.listExperiments('target-run');
  assert.ok(experiment);
  store.saveExperiment({ ...experiment, status: 'running' });
  await assert.rejects(targetCommand(['inspect', 'target-run'], env), /ledger/);
});

await test('a benchmark is reproducible, calls no model and feeds the projection', async (t) => {
  const options = await prepare(t);
  const request = { mode: 'benchmark' as const, count: 3, seed: 7 };
  const first = await runTarget({ ...options, start: { target: 'mini', request } });
  const manifest = readJson(join(first.directory, 'manifest.json'), targetManifestSchema);
  assert.equal(manifest.candidates.total, 8);
  assert.deepEqual(manifest.candidates.byKind, { comparison: 6, 'boolean-operand-removal': 2 });
  assert.equal(new Set(manifest.mutants.map((item) => item.id)).size, 3);
  assert.deepEqual(first.summary.modelCalls, []);
  assert.ok(first.summary.medianMs > 0 && first.summary.p90Ms >= first.summary.medianMs);
  const env = { NIGHTPROOF_DATA_DIR: options.dataDir };
  const projection = await targetCommand(['project', 'target-run', 'target-run'], env);
  assert.match(projection, /"requiredHours": 8.75/);
  assert.match(projection, /"survivorHours": null/);
  assert.match(projection, /"sufficient": false/);
});

await test('SIGKILL during an experiment resumes the same run without repeating or losing work', async (t) => {
  const options = await prepare(t, scripted(GOOD_TEST).generate);
  const configPath = join(options.dataDir, 'config.json');
  writeJson(configPath, options.test.config);
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      resolve('tests/helpers/target-crash-worker.ts'),
      options.dataDir,
      configPath,
    ],
    { env: testEnvironment(options.dataDir), stdio: ['ignore', 'ignore', 'inherit', 'ipc'] },
  );
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  const [interrupted] = (await Promise.race([
    once(child, 'message'),
    once(child, 'exit').then(() => {
      throw new Error('The worker exited before its second experiment');
    }),
  ])) as [string];
  const exit = once(child, 'exit');
  child.kill('SIGKILL');
  assert.deepEqual(await exit, [null, 'SIGKILL']);

  const directory = join(options.dataDir, 'runs', 'crash');
  const store = new StateStore(join(options.dataDir, 'state.sqlite'));
  t.after(() => {
    store.close();
  });
  const before = store.listExperiments('crash');
  const finished = before.find((item) => item.status === 'completed');
  assert.ok(finished);
  assert.equal(before.find((item) => item.id === interrupted)?.status, 'running');
  const evidence = join(directory, 'experiments', finished.mutation.id, 'existing-1.json');
  const recorded = readText(evidence);
  // What a killed test process leaves behind.
  mkdirSync(join(directory, 'work', 'existing-1-stale'), { recursive: true });

  const outcome = await runTarget({ ...resumed(options), runId: 'crash' });
  assert.equal(outcome.resumed, true);
  assert.deepEqual(outcome.consistency, {
    experiments: 2,
    patches: 1,
    interruptedAndRetried: [interrupted],
  });
  assert.equal(readText(evidence), recorded);
  assert.equal(store.getExperiment(finished.id)?.attempts, 1);
  assert.deepEqual(store.getExperiment(finished.id)?.result, finished.result);
  assert.equal(existsSync(join(directory, 'work', 'existing-1-stale')), false);
  const completed = store
    .listEvents('crash')
    .filter((event) => event.kind === 'experiment.completed')
    .map((event) => event.id);
  assert.equal(completed.length, 2);
  assert.equal(new Set(completed).size, 2);
});

await test('two unusable replies leave the survivor open, and the call budget is enforced', async (t) => {
  const failing = GOOD_TEST.replace('== 2', '== 9');
  const options = await prepare(t, scripted('import os\n', failing).generate);
  const { summary, consistency } = await runTarget(options);
  assert.deepEqual(
    summary.verdicts.map((item) => item.reason),
    [
      'the code is outside the allowed test grammar',
      'it does not pass three times on the original source',
    ],
  );
  assert.equal(consistency.patches, 0);
  const limited = await prepare(t, scripted(GOOD_TEST).generate, { maxModelCalls: 0 });
  await assert.rejects(runTarget(limited), /budget is exhausted/);
});

await test('only a proven refusal before any model step can be retried, and it stays on record', async (t) => {
  const reply = (value: object, exitCode: number): CommandResult => ({
    command: ['fixture-only'],
    cwd: '/test-fixture',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
    durationMs: 1000,
    exitCode,
    signal: null,
    timedOut: false,
    outputLimitExceeded: false,
    spawnError: null,
    stdout: JSON.stringify(value),
    stderr: '',
  });
  const blocked = {
    model_steps: 0,
    exit_classification: 'failure',
    outcome: { status: 'failed' },
    error: 'quota exhausted; resets in 4d',
  };
  let calls = 0;
  const options = await prepare(
    t,
    tirionPrompt(() => {
      calls++;
      return Promise.resolve(reply(blocked, 1));
    }),
  );
  await assert.rejects(runTarget(options), /generation blocked/);
  await assert.rejects(runTarget(resumed(options)), /generation blocked/);
  assert.equal(calls, 1);
  const test = { ...options.test, generator: scripted(GOOD_TEST).generate };
  const outcome = await runTarget({ ...resumed(options), test, retryPreflight: true });
  assert.equal(outcome.consistency.patches, 1);
  assert.deepEqual(
    outcome.summary.modelCalls.map((call) => [call.attempt, call.exitCode]),
    [
      [1, 1],
      [1, 0],
    ],
  );
  assert.equal(outcome.summary.survivorCyclesMs.length, 1);
});

await test('unstable, failing and missing baselines and changed identities stop a run', async (t) => {
  const failing = await prepare(
    t,
    undefined,
    {},
    `${EXISTING}\n\ndef test_bad():\n    assert both(0, 0)\n`,
  );
  await assert.rejects(runTarget(failing), /changed outcome: tests\/test_limits.py::test_bad/);
  const excluded = await prepare(
    t,
    scripted(GOOD_TEST).generate,
    { excludedTests: [{ id: 'tests/test_limits.py::test_bad', reason: 'fixture' }] },
    `${EXISTING}\n\ndef test_bad():\n    assert both(0, 0)\n`,
  );
  assert.equal((await runTarget(excluded)).consistency.experiments, 2);

  const writes = `${EXISTING}\n\ndef test_writes():\n    open('mini/new.py', 'w').close()\n`;
  await assert.rejects(runTarget(await prepare(t, undefined, {}, writes)), /changed files/);
  const skipped =
    'import pytest\nimport mini.limits\n\n@pytest.mark.skip\ndef test_a():\n    pass\n';
  await assert.rejects(
    runTarget(await prepare(t, undefined, { doctestModules: false }, skipped)),
    /no passing tests/,
  );

  const options = await prepare(t, undefined, { maxModelCalls: 0 });
  await assert.rejects(runTarget(options), /budget/);
  const changed = { ...options.test.config, perTestTimeoutMs: 4000 };
  await assert.rejects(
    runTarget({ ...resumed(options), test: { ...options.test, config: changed } }),
    /identity changed/,
  );
  const moved = { ...options.test.config, commit: '0'.repeat(40) };
  await assert.rejects(
    runTarget({ ...resumed(options), test: { ...options.test, config: moved } }),
    /identity mismatch/,
  );
  await assert.rejects(
    runTarget({ ...options, runId: 'moved', test: { ...options.test, config: moved } }),
    /Command failed/,
  );
  const [investigation] = options.test.config.investigations;
  assert.ok(investigation);
  const select = { ...investigation.select, sourceLine: 'if upper < other:' };
  const missing = { ...options.test.config, investigations: [{ ...investigation, select }] };
  await assert.rejects(
    runTarget({ ...options, runId: 'missing', test: { ...options.test, config: missing } }),
    /matches 0 pinned mutations/,
  );
});

await test('licence changes, links and unsafe configurations are refused', async (t) => {
  const root = temporaryDirectory(t);
  const config = targetFixture(root);
  const licence = { ...config.licence, sha256: '0'.repeat(64) };
  const target = new PinnedTarget({ ...config, licence }, root, PYTHON);
  await target.setup('/usr/bin:/bin');
  const copy = join(root, 'copy');
  mkdirSync(copy);
  await assert.rejects(target.export(copy), /licence hash/);
  symlinkSync('/etc/hosts', join(copy, 'link'));
  assert.throws(() => digestTree(copy), /regular files/);
  for (const change of [
    { include: ['../outside'] },
    { modules: ['/etc/passwd'] },
    { tests: ['-q'] },
    { requirements: ['pytest>=8'] },
    { concurrency: 2 },
    { maxModelCalls: 5 },
    { commit: 'main' },
    { unknown: true },
  ])
    assert.equal(targetConfigSchema.safeParse({ ...config, ...change }).success, false);
  const installed = new PinnedTarget({ ...config, distribution: 'pytest' }, root, PYTHON);
  await assert.rejects(installed.environment(), /must not be installed/);
  const missing = 'freezegun 1 requires python-dateutil, which is not installed.\n';
  assert.deepEqual(dependencyProblems(missing, 'python-dateutil'), []);
  assert.equal(dependencyProblems(missing, 'other').length, 1);
  assert.deepEqual(dependencyProblems('No broken requirements found.\n', 'mini'), []);
  assert.equal(loadTargetConfig('dateutil').distribution, 'python-dateutil');
  const boltons = loadTargetConfig('boltons');
  assert.equal(boltons.commit, 'd31d821d56c8f7756af9c30a864077f2e5855321');
  assert.equal(boltons.investigations.length, 2);
  assert.throws(() => loadTargetConfig('../package'));
});

await test('the target command line rejects misuse before doing anything', async () => {
  for (const args of [
    [],
    ['setup'],
    ['run', 'x'],
    ['resume', 'a', 'b'],
    ['inspect', 'a', 'b', 'c'],
  ])
    await assert.rejects(targetCommand(args, {}), /Usage/);
  await assert.rejects(targetCommand(['benchmark', 'boltons', 'x', '--count=0', '--seed=1'], {}));
  await assert.rejects(targetCommand(['inspect', '../escape'], {}), /Run ID/);
  await assert.rejects(targetCommand(['resume', 'x', '--unknown'], {}));
});
