import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { z } from 'zod';
import { CampaignCalls } from '../src/campaign/calls.js';
import { campaignDirectory } from '../src/campaign/campaign.js';
import { projectCapacity } from '../src/campaign/capacity.js';
import {
  campaignConfigSchema,
  loadCampaignConfig,
  requiredThresholdSet,
} from '../src/campaign/config.js';
import { EventLog, readEvents, summarize } from '../src/campaign/events.js';
import { asIntegrityFailure, IntegrityError } from '../src/campaign/integrity.js';
import { CampaignLedger } from '../src/campaign/ledger.js';
import { preflight, type Probes } from '../src/campaign/preflight.js';
import { isTargetProcess } from '../src/campaign/processes.js';
import {
  collectExclusions,
  interleave,
  queueSchema,
  verifyExclusions,
  type QueueBatch,
} from '../src/campaign/queue.js';
import { runManually } from '../src/campaign/supervisor.js';
import { atomicWrite, hash, readJson, readText, writeJson } from '../src/evidence/files.js';
import { commandResultSchema } from '../src/execution/process.js';
import { defaultSandbox } from '../src/execution/sandbox.js';
import { targetCommand } from '../src/target-cli.js';
import { driverHash, TARGET_DRIVER } from '../src/target/cases.js';
import { loadTargetConfig, testConfigurationHash } from '../src/target/config.js';
import { targetManifestSchema, type TargetSummary } from '../src/target/contracts.js';
import { mutantId } from '../src/target/enumeration.js';
import { outcomeClass } from '../src/target/outcomes.js';
import {
  campaignConfig,
  campaignFixture,
  fixtureRuntime,
  offlineGenerator,
  processesReadable,
} from './helpers/campaign-fixture.js';
import { temporaryDirectory } from './helpers/fixtures.js';

const real = { skip: !processesReadable && 'process information cannot be read here' };
const COMMIT = 'a'.repeat(40);

function ledgerFor(t: TestContext): CampaignLedger {
  const ledger = new CampaignLedger(join(temporaryDirectory(t), 'ledger.sqlite'));
  t.after(() => {
    ledger.close();
  });
  return ledger;
}

await test('events are ordered, sanitised, and survive a write that a crash cut off', (t) => {
  const directory = temporaryDirectory(t);
  const log = new EventLog(directory);
  log.append('first', {
    path: join(homedir(), 'private/file'),
    nested: [{ text: 'password=hunter2-secret' }],
    count: 3,
  });
  appendFileSync(join(directory, 'campaign-events.jsonl'), '{"sequence":2,"timest');
  const other = new EventLog(directory);
  other.append('second', { ok: true, nothing: null });
  other.close();
  log.append('third', {});
  log.close();
  const events = readEvents(directory);
  assert.deepEqual(
    events.map((event) => [event.sequence, event.kind]),
    [
      [1, 'first'],
      [2, 'second'],
      [3, 'third'],
    ],
  );
  assert.equal(events[0]?.['path'], '~/private/file');
  assert.doesNotMatch(readText(join(directory, 'campaign-events.jsonl')), /hunter2/);
  assert.ok(events.every((event) => event.timestamp.endsWith('Z') && event.elapsedMs >= 0));
  assert.deepEqual(readEvents(join(directory, 'absent')), []);
});

await test('model calls are limited across the campaign, and interrupted ones stay counted', (t) => {
  const ledger = ledgerFor(t);
  const logged: [string, Record<string, unknown>][] = [];
  let now = Date.parse('2026-01-01T00:00:00.000Z');
  const policy = { maxCallsPerHour: 2, maxCallsTotal: 4, backoffMs: 1000, maxBackoffMs: 3000 };
  const make = () =>
    new CampaignCalls(
      ledger,
      policy,
      (kind, fields) => logged.push([kind, fields]),
      () => now,
    );
  const calls = make();
  const done = { outcome: 'generated' as const, durationMs: 5, exitCode: 0, resetsAt: null };
  assert.equal(calls.available(), 2);
  calls.finished(calls.started('b1', 'm1', 1), done);
  calls.started('b1', 'm2', 1);
  assert.deepEqual(calls.blocked(), {
    reason: 'deferred-quota',
    retryAt: '2026-01-01T01:00:00.000Z',
  });

  // The process died here: the second call may or may not have been answered.
  const resumed = make();
  resumed.recover([]);
  assert.equal(resumed.wasInterrupted('m2', 1), true);
  assert.equal(resumed.wasInterrupted('m1', 1), false);
  assert.equal(logged.filter(([kind]) => kind === 'model-call-interrupted').length, 1);
  assert.equal(resumed.available(), 0);
  now += 3600001;
  assert.equal(resumed.available(), 2);
  resumed.finished(resumed.started('b2', 'm3', 1), done);
  now += 3600001;
  resumed.finished(resumed.started('b2', 'm4', 1), done);
  assert.deepEqual(resumed.blocked(), { reason: 'call-cap', retryAt: null });
  assert.equal(resumed.available(), 0);
});

await test('refusals and failures pause generation, and five failures in a row end it', (t) => {
  const ledger = ledgerFor(t);
  const kinds: string[] = [];
  let now = Date.parse('2026-01-01T00:00:00.000Z');
  const calls = new CampaignCalls(
    ledger,
    { maxCallsPerHour: 100, maxCallsTotal: 100, backoffMs: 1000, maxBackoffMs: 3000 },
    (kind) => kinds.push(kind),
    () => now,
  );
  const end = (
    outcome: 'generated' | 'failed' | 'refused-quota',
    resetsAt: string | null = null,
  ) => {
    calls.finished(calls.started('b', `m${String(kinds.length)}`, 1), {
      outcome,
      durationMs: 1,
      exitCode: 1,
      resetsAt,
    });
  };
  end('refused-quota', '2026-01-01T00:30:00.000Z');
  assert.equal(calls.blocked()?.retryAt, '2026-01-01T00:30:00.000Z');
  now += 1800001;
  assert.equal(calls.blocked(), null);
  assert.ok(kinds.includes('generation-resumed'));
  end('failed');
  assert.equal(Date.parse(calls.blocked()?.retryAt ?? '') - now, 1000);
  now += 1001;
  end('generated');
  for (let failure = 1; failure <= 5; failure++) {
    end('failed');
    now += 3001;
  }
  assert.deepEqual(calls.blocked(), { reason: 'call-cap', retryAt: null });
  assert.equal(kinds.filter((kind) => kind === 'generation-disabled').length, 1);
});

await test('batches alternate, with one inserted at a fixed rate and the rest at the end', () => {
  const batches = (target: string, count: number): QueueBatch[] =>
    Array.from({ length: count }, (_, index) => ({
      id: `${target}${String(index + 1)}`,
      target,
      mutants: ['m'],
    }));
  const queue = interleave(
    { b: batches('b', 4), d: batches('d', 2), m: batches('m', 4) },
    { alternate: ['b', 'd'], insert: 'm', insertEvery: 4 },
  );
  assert.deepEqual(
    queue.map((item) => item.id),
    ['b1', 'd1', 'b2', 'd2', 'm1', 'b3', 'b4', 'm2', 'm3', 'm4'],
  );
});

await test('the committed campaigns are valid, and a qualifying ID needs qualifying thresholds', async () => {
  const night = loadCampaignConfig('night-001');
  assert.equal(night.windowMinutes, 435);
  assert.equal(night.batchSize, 40);
  assert.equal(night.maxCallsTotal, 140);
  assert.equal(night.thresholdSet, 'qualifying');
  assert.deepEqual(night.ordering, {
    alternate: ['boltons', 'dateutil'],
    insert: 'more-itertools',
    insertEvery: 4,
  });
  const rehearsal = loadCampaignConfig('rehearsal-001');
  assert.equal(rehearsal.windowMinutes, 20);
  assert.equal(rehearsal.maxCallsTotal, 3);
  assert.equal(rehearsal.thresholdSet, 'rehearsal');
  assert.equal(requiredThresholdSet('night-002'), 'qualifying');
  assert.throws(() => loadCampaignConfig('../night-001'), /Run ID/);
  assert.throws(() =>
    campaignConfigSchema.parse({ ...night, targets: ['boltons', 'dateutil', 'humanize'] }),
  );
  for (const args of [
    ['campaign'],
    ['campaign', 'launch', 'night-001'],
    ['campaign', 'resume', 'night-001', 'extra'],
    ['campaign', 'resume', 'night-001', '--start'],
    ['campaign', 'supervise', 'night-001', '--exclude-from', '/tmp'],
  ])
    await assert.rejects(targetCommand(args, {}), /Usage/);
});

await test('only the target driver, or a profile of this very campaign, is a target process', () => {
  const prefixes = ['/data/campaigns/night-001/', '/data/runs/night-001-'];
  const is = (command: string): boolean => isTargetProcess(command, prefixes);
  assert.equal(is(`/venv/bin/python ${TARGET_DRIVER} pytest -- tests`), true);
  assert.equal(is('/usr/bin/sandbox-exec -f /data/runs/night-001-boltons-b001/a.sb python'), true);
  assert.equal(is('/usr/bin/sandbox-exec -f /data/runs/night-002-boltons-b001/a.sb python'), false);
  assert.equal(is('/venv/bin/python other.py pytest'), false);
  assert.equal(is(`vim ${TARGET_DRIVER} notes`), false);
});

await test(
  'a refusal pauses only generation, and deferred survivors are swept later',
  real,
  async (t) => {
    const { path } = await campaignFixture(temporaryDirectory(t), {
      source: 'def both(a, b):\n    return a > 0 and b > 0\n',
      tests:
        'from mini.limits import both\n\n\ndef test_both():\n    assert both(1, 1) is True\n    assert both(-1, 1) is False\n',
      config: { batchSize: 7, maxCallsTotal: 9, backoffMs: 12000, maxBackoffMs: 12000 },
    });
    const runtime = fixtureRuntime(path);
    assert.ok(runtime.setup.test);
    const answer = offlineGenerator();
    let calls = 0;
    runtime.setup.test.generator = async (request) => {
      const reply = await answer(request);
      if (++calls > 1)
        return {
          ...reply,
          source:
            'from mini.limits import both\n\n\ndef test_second():\n    assert both(1, -1) is False\n',
        };
      const receipt = join(request.directory, 'generation.command.json');
      const refused = { exit_classification: 'failure', error: 'usage limit reached' };
      writeJson(receipt, {
        ...readJson(receipt, commandResultSchema),
        exitCode: 1,
        stdout: JSON.stringify(refused),
      });
      throw new Error('refused');
    };
    const summary = await runManually(runtime, { start: true, excludeFrom: [] });
    const events = readEvents(campaignDirectory(runtime.setup));
    const position = (kind: string): number => events.findIndex((event) => event.kind === kind);
    const lastBatch = events.findLastIndex((event) => event.kind === 'batch-end');
    assert.ok(position('generation-paused') > 0);
    assert.ok(position('sweep-start') > lastBatch, 'mutation work went on during the pause');
    assert.ok(position('waiting-start') > lastBatch, 'waiting only began without other work');
    assert.ok(summary.waitingMs > 0);
    assert.ok(summary.acceptedTests > 0);
    assert.ok(summary.remeasurements > 0);
    assert.equal(summary.modelCalls.started, calls);
    assert.equal(summary.batches.failed, 0);
  },
);

await test(
  'a sandbox that does not start stops the campaign instead of giving results',
  real,
  async (t) => {
    const { path, fixture } = await campaignFixture(temporaryDirectory(t), {});
    const runtime = fixtureRuntime(path);
    assert.ok(runtime.setup.test);
    runtime.setup.test.sandbox = {
      ...defaultSandbox(fixture.dataDir),
      wrapper: '/no/sandbox-exec',
    };
    await assert.rejects(
      runManually(runtime, { start: true, excludeFrom: [] }),
      (error) => error instanceof IntegrityError && error.message.includes('sandbox did not start'),
    );
    const events = readEvents(campaignDirectory(runtime.setup));
    assert.equal(events.filter((event) => event.kind === 'integrity-refusal').length, 1);
    assert.equal(events.filter((event) => event.kind === 'experiment-end').length, 0);
  },
);

await test('every timeout class is separate and never part of a valid result', () => {
  const of = (outcome: 'killed' | 'invalid', reason: string) => outcomeClass({ outcome, reason });
  assert.equal(of('killed', 'per-test timeout in x'), 'killed');
  assert.equal(of('invalid', 'per-test timeout in tests/a.py::b'), 'test-timeout');
  assert.equal(of('invalid', 'the whole run timed out'), 'case-timeout');
  assert.equal(of('invalid', 'test collection failed'), 'other-invalid');
});

const CLASSES = `STEPS = 2
while STEPS > 0:
    STEPS = STEPS - 1
if STEPS > 0:
    raise RuntimeError


def countdown(n):
    while n > 0:
        n = n - 1
    return n
`;
const CLASSES_TESTS =
  'from mini.limits import countdown\n\n\ndef test_countdown():\n    assert countdown(2) == 0\n';

await test(
  'each outcome class gives one event and one bucket, recomputable from the events',
  real,
  async (t) => {
    const { path, fixture } = await campaignFixture(temporaryDirectory(t), {
      source: CLASSES,
      tests: CLASSES_TESTS,
      target: { perTestTimeoutMs: 1000, caseTimeoutMs: 3000 },
      config: { batchSize: 100, maxCallsTotal: 0 },
    });
    const runtime = fixtureRuntime(path);
    const summary = await runManually(runtime, { start: true, excludeFrom: [] });
    const events = readEvents(campaignDirectory(runtime.setup));
    assert.deepEqual(
      summarize(events).targets,
      readJson(
        join(campaignDirectory(runtime.setup), 'campaign-summary.json'),
        z.object({ targets: z.unknown() }),
      ).targets,
    );
    const classes = summary.targets['mini']?.classes;
    assert.ok(classes);
    const ends = events.filter((event) => event.kind === 'experiment-end');
    for (const name of ['test-timeout', 'case-timeout', 'other-invalid'] as const) {
      const own = events.filter((event) => event.kind === `experiment-${name}`);
      assert.ok(own.length > 0, `the fixture has a ${name}`);
      assert.equal(own.length, classes[name].count);
      assert.equal(new Set(own.map((event) => event['mutantId'])).size, own.length);
      assert.equal(ends.filter((event) => event['outcomeClass'] === name).length, own.length);
      assert.ok(own.every((event) => event['outcome'] === 'invalid'));
    }
    assert.ok(classes['case-timeout'].durationMs >= 3000 * classes['case-timeout'].count);
    const total = Object.values(classes).reduce((sum, item) => sum + item.count, 0);
    assert.equal(total, ends.length);

    // A second campaign in the same data directory never repeats a mutant of the first one.
    const exclusions = collectExclusions(fixture.dataDir, []);
    assert.deepEqual(
      exclusions.map((item) => item.mutants.length),
      [total],
    );
    const second = { ...fixture, config: campaignConfig(['mini'], { id: 'demo-002' }) };
    writeJson(path, second);
    await runManually(fixtureRuntime(path), { start: true, excludeFrom: [] });
    const directory = campaignDirectory(fixtureRuntime(path).setup);
    const queue = readJson(join(directory, 'queue.json'), queueSchema);
    assert.equal(queue.batches.length, 0);
    assert.equal(queue.targets['mini']?.excluded, total);
    assert.deepEqual(queue.exclusions[0]?.perTarget, { mini: total });
  },
);

await test('a changed exclusion, queue or identity stops a campaign', real, async (t) => {
  const root = temporaryDirectory(t);
  const small = 'def both(a, b):\n    return a > 0 and b > 0\n';
  const tests = 'from mini.limits import both\n\n\ndef test_both():\n    assert both(1, 1)\n';
  const { path, fixture } = await campaignFixture(root, {
    source: small,
    tests,
    config: { maxCallsTotal: 0, batchSize: 2, windowMinutes: 0.001 },
  });
  const other = join(root, 'other/runs/old/manifest.json');
  writeJson(other, { mutants: [{ id: 'm-1' }] });
  const runtime = fixtureRuntime(path);
  const stop = { ...runtime.setup, checkSonar: () => Promise.reject(new Error('crash')) };
  const start = { start: true, excludeFrom: [join(root, 'other')] };
  await assert.rejects(runManually({ ...runtime, setup: stop }, start), /crash/);
  await assert.rejects(runManually(runtime, start), /already started/);
  const resume = { start: false, excludeFrom: [] };
  await assert.rejects(
    runManually({ ...runtime, setup: { ...runtime.setup, commit: 'other' } }, resume),
    IntegrityError,
  );
  const original = readText(other);
  atomicWrite(other, '{"mutants":[]}');
  await assert.rejects(runManually(runtime, resume), /exclusion source changed/);
  atomicWrite(other, original);
  await runManually(runtime, resume);
  const directory = campaignDirectory(runtime.setup);
  const refusals = readEvents(directory).filter((event) => event.kind === 'integrity-refusal');
  assert.equal(refusals.length, 2);
  atomicWrite(join(directory, 'queue.json'), '{}');
  await assert.rejects(runManually(runtime, resume), /frozen queue has changed/);
  await assert.rejects(
    runManually(
      { ...runtime, setup: { ...runtime.setup, config: { ...fixture.config, id: 'demo-9' } } },
      resume,
    ),
    /No such campaign/,
  );
  assert.throws(() => collectExclusions(fixture.dataDir, [join(root, 'absent')]), /No runs/);
  verifyExclusions([]);
  assert.ok(asIntegrityFailure(new Error('Mutation hash mismatch')) instanceof IntegrityError);
  assert.equal((asIntegrityFailure(new Error('disk full')) as Error).message, 'disk full');
});

function benchmark(durations: [string, string, number][], calls: number): TargetSummary {
  return {
    results: durations.map(([outcome, reason, durationMs], index) => ({
      mutantId: `m-${String(index)}`,
      outcome,
      reason,
      killedBy: [],
      executions: 1,
      durationMs,
    })),
    modelCalls: Array.from({ length: calls }, () => ({ outcome: 'generated' })),
    survivors: [
      { resolution: 'accepted', cycleMs: 10000 },
      { resolution: 'possibly-equivalent', cycleMs: 30000 },
    ],
    remeasure: { results: [{ durationMs: 4000 }] },
  } as unknown as TargetSummary;
}

await test('capacity counts valid results only, each other part once, and prints its arithmetic', () => {
  const valid = Array.from({ length: 26 }, (): [string, string, number] => ['killed', '', 25000]);
  const summary = benchmark(
    [
      ...valid,
      ['invalid', 'per-test timeout in a', 11000],
      ['invalid', 'per-test timeout in a', 12000],
      ['invalid', 'the whole run timed out', 300000],
      ['invalid', 'the whole run timed out', 301000],
    ],
    4,
  );
  const config = campaignConfig(['mini'], { maxCallsTotal: 140 });
  const capacity = projectCapacity(config, { mini: 1000 }, { mini: summary });
  const [target] = capacity.targets;
  assert.ok(target);
  assert.ok(Math.abs(target.validRate[0] - 0.7032) < 0.001);
  assert.equal(target.productiveHours, (1000 * target.validRate[0] * 25000) / 3600000);
  // Measured durations: about 11 s for one class and 300 s for the other.
  assert.equal(target.overheads['test-timeout'].medianMs, 11000);
  assert.equal(target.overheads['case-timeout'].medianMs, 300000);
  assert.equal(target.overheads['other-invalid'].hours, 0);
  // Four observed calls, not the ceiling of 140: two cycles, one accepted test.
  assert.equal(capacity.generation.plannedCalls, 4);
  assert.equal(capacity.generation.hours, (2 * 10000) / 3600000);
  assert.equal(capacity.remeasurement.hours, 4000 / 3600000);
  assert.equal(
    capacity.totalHours,
    capacity.executionHours + capacity.generation.hours + capacity.remeasurement.hours,
  );
  assert.equal(capacity.passed, true);
  assert.match(capacity.arithmetic.join('\n'), /case-timeout overhead, not productive/);
  const night = { ...config, thresholdSet: 'qualifying' as const };
  assert.equal(projectCapacity(night, { mini: 1000 }, { mini: summary }).passed, false);
  assert.equal(projectCapacity(night, { mini: 3000 }, { mini: summary }).passed, true);
});

await test('every preflight check refuses on its own', async (t) => {
  const { path, fixture } = await campaignFixture(temporaryDirectory(t), {});
  const { setup } = fixtureRuntime(path);
  const summaryPath = join(fixture.dataDir, 'runs/bench/summary.json');
  mkdirSync(join(fixture.dataDir, 'runs/bench'), { recursive: true });
  const results = Array.from({ length: 30 }, (_, index) => ({
    mutantId: `m-${String(index)}`,
    outcome: 'killed',
    reason: '',
    killedBy: [],
    executions: 2,
    durationMs: 600000,
  }));
  writeJson(summaryPath, {
    runId: 'bench',
    evidence: 'real-third-party-target',
    completedAt: new Date().toISOString(),
    concurrency: 1,
    outcomes: { killed: 30, survived: 0, uncertain: 0, invalid: 0 },
    medianMs: 1,
    p90Ms: 1,
    survivalRate: 0,
    results,
    verdicts: [],
    modelCalls: [],
    survivorCyclesMs: [],
  });
  const benchmarks = { mini: { run: 'bench', summarySha256: hash(readText(summaryPath)) } };
  const ready = { ...setup, commit: COMMIT, config: { ...fixture.config, benchmarks } };
  const good: Probes = {
    run: (command, args) => {
      const replies: Record<string, string> = {
        status: '',
        'rev-parse': COMMIT,
        'ls-remote': `${COMMIT}\trefs/heads/main`,
        '--version': 'tirion test',
        auth: '{"data":{"statuses":[{"provider":"claude-plan","status":"ok"}]}}',
        '-g': "Now drawing from 'AC Power'\n -InternalBattery-0",
      };
      return Promise.resolve(replies[args[0] ?? ''] ?? command);
    },
    json: (url) =>
      Promise.resolve(
        url.includes('github')
          ? { workflow_runs: [{ name: 'CI', status: 'completed', conclusion: 'success' }] }
          : url.includes('qualitygates')
            ? { projectStatus: { status: 'OK' } }
            : { analyses: [{ date: 'now', revision: COMMIT }] },
      ),
    freeBytes: () => 20 * 1024 ** 3,
    exists: () => true,
    checkTarget: () => Promise.resolve('ok'),
    proveSandbox: () => Promise.resolve('ok'),
  };
  const logged: string[] = [];
  const failing = async (change: Partial<Probes>, other = ready): Promise<string[]> => {
    const report = await preflight(other, { ...good, ...change }, [], (kind) => logged.push(kind));
    assert.equal(
      report.passed,
      report.checks.every((item) => item.passed),
    );
    return report.checks.filter((item) => !item.passed).map((item) => item.check);
  };
  assert.deepEqual(await failing({}), []);
  assert.equal(logged.filter((kind) => kind === 'preflight-check').length, 14);
  const answer =
    (first: string, reply: string): Probes['run'] =>
    (command, args) =>
      args[0] === first ? Promise.resolve(reply) : good.run(command, args);
  const json =
    (part: string, reply: unknown): Probes['json'] =>
    (url) =>
      url.includes(part) ? Promise.resolve(reply) : good.json(url);
  const no = (): Promise<never> => Promise.reject(new Error('no'));
  const running = { workflow_runs: [{ name: 'CI', status: 'in_progress', conclusion: null }] };
  const signedOut = '{"data":{"statuses":[{"provider":"claude-plan","status":"missing"}]}}';
  const cases: [string, Partial<Probes>][] = [
    ['clean-worktree', { run: answer('status', ' M a.ts') }],
    ['origin-main', { run: answer('ls-remote', `${'b'.repeat(40)}\tmain`) }],
    ['hosted-ci', { json: json('github', running) }],
    ['hosted-ci', { json: json('github', { workflow_runs: [] }) }],
    ['quality-gate', { json: json('qualitygates', { projectStatus: { status: 'ERROR' } }) }],
    ['quality-gate', { json: json('analyses', { analyses: [{ date: 'x', revision: 'old' }] }) }],
    ['target:mini', { checkTarget: no }],
    ['sandbox:mini', { proveSandbox: no }],
    ['tirion', { run: answer('auth', signedOut) }],
    ['disk', { freeBytes: () => 9 * 1024 ** 3 }],
    ['ac-power', { run: answer('-g', "Now drawing from 'Battery Power'") }],
    ['caffeinate', { exists: () => false }],
  ];
  for (const [name, change] of cases) assert.deepEqual(await failing(change), [name]);
  assert.deepEqual(await failing({}, { ...ready, checkSonar: no }), ['sonar-source']);
  const night = { ...ready.config, id: 'night-9' };
  assert.deepEqual(await failing({}, { ...ready, config: night }), ['threshold-set']);
  const moved = { mini: { run: 'bench', summarySha256: '0'.repeat(64) } };
  assert.deepEqual(
    await failing({}, { ...ready, config: { ...ready.config, benchmarks: moved } }),
    ['capacity'],
  );
  const report = await preflight(ready, good, [join(fixture.dataDir, 'absent')], () => undefined);
  assert.deepEqual(
    report.checks.filter((item) => !item.passed).map((item) => item.check),
    ['exclusions', 'capacity'],
  );
});

await test('the driver and the stored mutants keep the identities they had before campaigns', () => {
  // The value at the accepted Step 4B commit. A change would break every stored comparison.
  assert.equal(driverHash(), 'b6e7bfe6ee19bfa6aa5a19681371aba10edd260a1f7033c52f4a63170183f64a');
  const runs = resolve('.nightproof/runs');
  for (const [target, run] of [
    ['boltons', 'boltons-expanded-001'],
    ['dateutil', 'dateutil-expanded-001'],
    ['more-itertools', 'more-itertools-expanded-001'],
  ] as const) {
    const path = join(runs, run, 'manifest.json');
    // Runtime evidence is never committed, so it exists only on the machine that made it.
    if (!existsSync(path)) continue;
    const { mutants } = readJson(path, targetManifestSchema);
    const config = loadTargetConfig(target);
    assert.equal(mutants.length, 30);
    for (const mutant of mutants)
      assert.equal(
        mutantId(config.commit, mutant.file, mutant, testConfigurationHash(config)),
        mutant.id,
      );
  }
});
