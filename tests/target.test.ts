import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, readdirSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  atomicWrite,
  canonicalPath,
  readJson,
  readText,
  writeJson,
} from '../src/evidence/files.js';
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
import { quotaLogSchema } from '../src/target/quota.js';
import { temporaryDirectory } from './helpers/fixtures.js';
import {
  EXISTING,
  fixtureSandbox,
  GOOD_TEST,
  scripted,
  targetFixture,
} from './helpers/target-fixture.js';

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
    test: { config, python: PYTHON, generator, sandbox: fixtureSandbox(canonicalPath(dataDir)) },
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
  const { total, byKind, byReason = {}, raw } = manifest.candidates;
  const sum = (counts: Record<string, number>): number =>
    Object.values(counts).reduce((left, right) => left + right, 0);
  assert.equal(byKind['comparison'], 6);
  assert.equal(byKind['boolean-operand-removal'], 2);
  assert.equal(byKind['condition-negation'], 1);
  assert.equal(total, sum(byKind));
  assert.equal(raw, total + sum(byReason));
  assert.equal(manifest.policy?.concurrencyReason, 'Fixture');
  assert.equal(new Set(manifest.mutants.map((item) => item.id)).size, 3);
  assert.deepEqual(first.summary.modelCalls, []);
  assert.ok(first.summary.medianMs > 0 && first.summary.p90Ms >= first.summary.medianMs);
  const env = { NIGHTPROOF_DATA_DIR: options.dataDir };
  const projection = await targetCommand(['project', 'target-run', 'target-run'], env);
  assert.match(projection, /"requiredHours": 8.75/);
  assert.match(projection, /"survivorHours": null/);
  assert.match(projection, /"sufficient": false/);
});

await test('the before/after stage adds accepted tests, runs once per ID and shows the improvement', async (t) => {
  const options = await prepare(t, scripted(GOOD_TEST).generate);
  await runTarget(options);
  const model = scripted(GOOD_TEST, GOOD_TEST);
  const request = {
    mode: 'benchmark' as const,
    count: 60,
    seed: 3,
    generate: 1,
    withRuns: ['target-run'],
  };
  const later = {
    ...options,
    runId: 'later',
    start: { target: 'mini', request },
    test: { ...options.test, generator: model.generate },
  };
  const { summary, directory, consistency } = await runTarget(later);
  const manifest = readJson(join(directory, 'manifest.json'), targetManifestSchema);
  const first = readJson(
    join(options.dataDir, 'runs/target-run/manifest.json'),
    targetManifestSchema,
  );
  // The earlier run's mutants are measured again only by the before/after stage.
  assert.equal(manifest.mutants.length, manifest.candidates.total - 2);
  const [survivor] = summary.survivors ?? [];
  assert.equal(survivor?.resolution, 'possibly-equivalent');
  assert.equal(survivor.verifiedAttempts, 2);
  assert.ok((survivor.cycleMs ?? 0) > 0);
  assert.match(model.prompts[0] ?? '', /--- a\/mini\/limits.py/);

  const stage = summary.remeasure;
  assert.ok(stage);
  assert.equal(stage.tests.length, 1);
  const gap = first.mutants[0]?.id;
  const closed = stage.results.find((item) => item.mutantId === gap);
  assert.equal(closed?.before, 'survived');
  assert.equal(closed.outcome, 'killed');
  assert.match(closed.id, /^r-[0-9a-f]{24}$/);
  assert.ok(stage.after.killed > stage.before.killed);
  assert.ok((stage.after.detection ?? 0) > (stage.before.detection ?? 1));
  assert.equal(stage.possiblyEquivalentExcluded, 1);
  assert.equal(new Set(stage.results.map((item) => item.id)).size, stage.results.length);

  const evidence = join(directory, 'remeasure', closed.id, 'after-1.json');
  const recorded = readText(evidence);
  const replay = await runTarget(resumed(later));
  assert.deepEqual(replay.summary, summary);
  assert.deepEqual(replay.consistency, consistency);
  assert.equal(readText(evidence), recorded);

  const env = { NIGHTPROOF_DATA_DIR: options.dataDir };
  const projection = await targetCommand(['project-conservative', '--safe-calls=2', 'later'], env);
  assert.match(projection, /"callsPerSurvivor": 2/);
  await assert.rejects(
    targetCommand(['project-conservative', '--safe-calls=2', 'target-run-x'], env),
  );
  const other = { ...request, withRuns: ['later'], excludeRuns: ['../escape'] };
  await assert.rejects(
    runTarget({ ...later, runId: 'bad', start: { target: 'mini', request: other } }),
    /Run ID/,
  );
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

await test('two unusable replies make a survivor a review item, and the call cap adds no calls', async (t) => {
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
  assert.equal(summary.survivors?.[0]?.resolution, 'possibly-equivalent');
  assert.equal(summary.remeasure, null);
  const limited = await prepare(t, scripted().generate, { maxModelCalls: 0 });
  const capped = await runTarget(limited);
  assert.equal(capped.summary.survivors?.[0]?.resolution, 'call-cap');
  assert.deepEqual(capped.summary.modelCalls, []);
});

function reply(value: object, exitCode: number): CommandResult {
  const now = new Date().toISOString();
  return {
    command: ['fixture-only'],
    cwd: '/test-fixture',
    startedAt: now,
    finishedAt: now,
    durationMs: 1000,
    exitCode,
    signal: null,
    timedOut: false,
    outputLimitExceeded: false,
    spawnError: null,
    stdout: JSON.stringify(value),
    stderr: '',
  };
}
function refusal(error: string): CommandResult {
  return reply(
    { model_steps: 0, exit_classification: 'failure', outcome: { status: 'failed' }, error },
    1,
  );
}
const answer = (source: string): CommandResult =>
  reply(
    {
      final_text: source,
      outcome: { status: 'completed' },
      exit_code: 0,
      exit_classification: 'success',
      model_steps: 1,
      tools: { calls: 0 },
      sandbox_degraded: false,
      approval_bypass: false,
      effective_restrictions: {
        deny_patterns: ['*'],
        max_model_requests: 1,
        no_subagents: true,
        no_memory_auto_save: true,
      },
      usage: { turn: { input_tokens: 10, output_tokens: 5 } },
    },
    0,
  );
/** Tirion replies in order, repeating the last one. */
function tirionReplies(...replies: CommandResult[]): {
  calls: () => number;
  generate: PromptGenerator;
} {
  let calls = 0;
  return {
    calls: () => calls,
    generate: tirionPrompt(() => {
      const next = replies[Math.min(calls++, replies.length - 1)];
      return next ? Promise.resolve(next) : Promise.reject(new Error('No reply'));
    }),
  };
}

await test('a quota refusal defers the survivor, waits once per the policy and then retries', async (t) => {
  const model = tirionReplies(refusal('usage limit reached'), answer(GOOD_TEST));
  const options = await prepare(t, model.generate);
  const { summary, directory } = await runTarget(options);
  assert.equal(model.calls(), 2);
  assert.equal(summary.survivors?.[0]?.resolution, 'accepted');
  assert.deepEqual(
    summary.modelCalls.map((call) => [call.attempt, call.outcome, call.tokens]),
    [
      [1, 'refused-quota', 'UNKNOWN'],
      [1, 'generated', { 'usage.turn.input_tokens': 10, 'usage.turn.output_tokens': 5 }],
    ],
  );
  // Waiting is reported on its own and is not part of the measured cycle.
  assert.ok((summary.waitingMs ?? 0) > 0);
  const log = readJson(join(directory, 'quota.json'), quotaLogSchema);
  assert.equal(log.refusals.length, 1);
  assert.equal(log.refusals[0]?.resetsAt, null);
  assert.equal(log.waiting.length, 1);
  assert.equal(summary.remeasure?.after.killed, 2);
});

await test('a call that spends its output limit without a test is a failed attempt, not a stopped run', async (t) => {
  const silent = {
    outcome: { status: 'incomplete', reason: 'recovery_exhausted' },
    exit_classification: 'incomplete',
    stop_reason: 'max_tokens',
    tools: { calls: 0 },
    usage: { turn: { output_tokens: 1500 } },
  };
  const model = tirionReplies(reply(silent, 1), answer(GOOD_TEST));
  const { summary } = await runTarget(await prepare(t, model.generate));
  assert.equal(model.calls(), 2);
  assert.deepEqual(
    summary.modelCalls.map((call) => [call.attempt, call.outcome]),
    [
      [1, 'no-answer'],
      [2, 'generated'],
    ],
  );
  assert.match(summary.verdicts[0]?.reason ?? '', /output token limit/);
  assert.equal(summary.survivors?.[0]?.resolution, 'accepted');
  assert.ok((summary.survivorCyclesMs[0] ?? 0) >= 2000);

  // Any other failure still stops the run, and resuming never repeats the call.
  const broken = tirionReplies(reply({ ...silent, stop_reason: 'error' }, 1));
  const options = await prepare(t, broken.generate);
  await assert.rejects(runTarget(options), /generation blocked/);
  await assert.rejects(runTarget(resumed(options)), /generation blocked/);
  assert.equal(broken.calls(), 1);
});

await test('a target without pytest settings gets an empty pytest.ini in its copies only', async (t) => {
  const tests = `${EXISTING}\n\ndef test_settings():\n    assert open('pytest.ini').read() == '[pytest]\\n'\n`;
  const options = await prepare(t, undefined, { emptyPytestConfig: true }, tests);
  const request = { mode: 'benchmark' as const, count: 1, seed: 1 };
  const { directory } = await runTarget({ ...options, start: { target: 'mini', request } });
  const manifest = readJson(join(directory, 'manifest.json'), targetManifestSchema);
  assert.equal(manifest.cleanTree['pytest.ini'], undefined);
  assert.equal(readJson(join(directory, 'baseline.json'), baselineSchema).counts.passed, 4);
});

await test('repeated refusals stop after the bounded retries, and long resets are not waited for', async (t) => {
  const stubborn = tirionReplies(refusal('rate limit'));
  const { summary } = await runTarget(await prepare(t, stubborn.generate));
  assert.equal(stubborn.calls(), 3);
  assert.equal(summary.survivors?.[0]?.resolution, 'deferred-quota');
  assert.equal(summary.outcomes.killed, 1);

  const distant = tirionReplies(refusal('quota exhausted; resets in 4d 11h'));
  const later = await runTarget(await prepare(t, distant.generate));
  assert.equal(distant.calls(), 1);
  assert.equal(later.summary.waitingMs, 0);
  assert.equal(later.summary.survivors?.[0]?.resolution, 'deferred-quota');

  const hourly = tirionReplies(answer(GOOD_TEST.replace('5, 2, 2', '5, 1, 2')));
  const limited = await prepare(t, hourly.generate);
  limited.test.config.quota.maxCallsPerHour = 1;
  const capped = await runTarget(limited);
  assert.equal(hourly.calls(), 1);
  assert.equal(capped.summary.survivors?.[0]?.resolution, 'deferred-quota');
});

await test('only a proven storage failure before any model step can be retried, and it stays on record', async (t) => {
  const blocked = {
    model_steps: 0,
    exit_classification: 'failure',
    outcome: { status: 'failed' },
    error: 'tool error: could not open storage-admission lock /fixture',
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

  const options = await prepare(t);
  await assert.rejects(runTarget(options), /Unexpected generation/);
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
    { maxModelCalls: 1001 },
    { model: 'chatgpt/gpt-6-astra' },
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
