import assert from 'node:assert/strict';
import test from 'node:test';
import { StateStore } from '../src/persistence/store.js';
import {
  classify,
  combine,
  defect,
  matches,
  outcomesHash,
  pytestCommand,
  relevantFailure,
  testOutcomes,
} from '../src/target/cases.js';
import { loadTargetConfig, moduleName, testConfigurationHash } from '../src/target/config.js';
import type { Mutant, TargetCaseEvidence, TestOutcome } from '../src/target/contracts.js';
import { mutantId } from '../src/target/enumeration.js';
import { PinnedTarget } from '../src/target/checkout.js';
import {
  combineProjections,
  percentile,
  stratifiedSample,
  type Projection,
} from '../src/target/stats.js';
import { experiment, progress, sampleRun } from './helpers/fixtures.js';

type Report = NonNullable<TargetCaseEvidence['report']>;
type Problem = Report['problems'][number];
const baseline: Record<string, TestOutcome> = { 't.py::a': 'passed', 't.py::b': 'skipped' };
const failure: Problem = {
  nodeId: 't.py::a',
  phase: 'call',
  outcome: 'failed',
  exceptionType: 'AssertionError',
  exceptionMessage: 'x',
  path: 't.py',
  line: 4,
  testLine: 4,
};
function evidence(
  report: Partial<Report> | null = {},
  command: Partial<TargetCaseEvidence['command']> = {},
  sourceIntact = true,
): TargetCaseEvidence {
  const exitCode = report?.exitCode ?? 0;
  return {
    name: 'fixture',
    fingerprint: 'fixture',
    selection: [],
    elapsedMs: 1,
    sourceIntact,
    command: {
      command: ['fixture'],
      cwd: '/fixture',
      startedAt: '2026-01-01T00:00:00.000Z',
      finishedAt: '2026-01-01T00:00:00.000Z',
      durationMs: 1,
      exitCode,
      signal: null,
      timedOut: false,
      outputLimitExceeded: false,
      spawnError: null,
      stdout: '',
      stderr: '',
      ...command,
    },
    report: report && {
      exitCode,
      collected: 2,
      counts: { passed: 1, failed: 0, skipped: 1, incomplete: 0 },
      outcomesHash: outcomesHash(baseline),
      collectionErrors: [],
      timeouts: [],
      imports: { mini: 'mini/__init__.py' },
      importsInsideCopy: true,
      problems: [],
      ...report,
    },
  };
}
const kill = (problems: Problem[] = [failure]): TargetCaseEvidence =>
  evidence({ exitCode: 1, outcomesHash: 'changed', problems });

await test('defective executions are invalid and never count as kills or survivors', () => {
  for (const [broken, reason] of [
    [evidence({}, { timedOut: true }), /whole run timed out/],
    [evidence({}, { outputLimitExceeded: true }), /output limit/],
    [evidence({}, { signal: 'SIGSEGV' }), /crashed/],
    [evidence({}, { spawnError: 'ENOENT' }), /crashed/],
    [evidence(null), /no valid/],
    [evidence({}, { exitCode: 1 }), /no valid/],
    [evidence({ timeouts: ['t.py::a'] }), /per-test timeout/],
    [evidence({ exitCode: 2, collectionErrors: ['x'] }), /collection/],
    [evidence({ importsInsideCopy: false }), /not imported from the copy/],
    [evidence({}, {}, false), /changed files/],
    [evidence({ exitCode: 5 }), /finish normally/],
    [evidence({ counts: { passed: 1, failed: 0, skipped: 0, incomplete: 1 } }), /did not finish/],
    [evidence({ outcomesHash: 'changed' }), /without a failing test/],
    [kill([{ ...failure, nodeId: 't.py::new' }]), /without a failing test/],
  ] as const) {
    const verdict = classify(broken, baseline);
    assert.equal(verdict.outcome, 'invalid');
    assert.match(verdict.reason, reason);
    assert.equal(matches(broken, baseline), false);
  }
  assert.equal(defect(evidence()), null);
  assert.equal(matches(evidence(), baseline), true);
});

await test('a kill needs the same failing tests twice; anything else is uncertain', () => {
  const survived = classify(evidence(), baseline);
  const killed = classify(kill(), baseline);
  assert.equal(survived.outcome, 'survived');
  assert.deepEqual(killed.killedBy, [
    { testId: 't.py::a', exceptionType: 'AssertionError', message: 'x' },
  ]);
  assert.equal(combine(killed, killed).outcome, 'killed');
  const strictExpectedFailure = kill([{ ...failure, nodeId: 't.py::b', exceptionType: null }]);
  assert.equal(classify(strictExpectedFailure, baseline).outcome, 'killed');
  assert.equal(combine(killed, survived).outcome, 'uncertain');
  const other = classify(kill([failure, { ...failure, nodeId: 't.py::c' }]), {
    ...baseline,
    't.py::c': 'passed',
  });
  assert.equal(combine(killed, other).outcome, 'uncertain');
});

await test('a generated test must fail at its own assertion or inside the asserted call', () => {
  const tests = { testNames: ['a'], assertions: [[3, 5]] as [number, number][] };
  const relevant = (change: Partial<Problem>): boolean =>
    relevantFailure(kill([{ ...failure, ...change }]), 't.py', 'mini/limits.py', tests);
  assert.equal(relevant({}), true);
  assert.equal(relevant({ exceptionType: 'Failed' }), true);
  assert.equal(relevant({ exceptionType: 'ValueError', path: 'mini/limits.py' }), true);
  assert.equal(relevant({ exceptionType: 'NameError' }), false);
  assert.equal(relevant({ exceptionType: 'ValueError', path: 'mini/other.py' }), false);
  assert.equal(relevant({ testLine: 9 }), false);
  assert.equal(relevant({ testLine: null }), false);
  assert.equal(relevant({ phase: 'setup' }), false);
  assert.equal(relevant({ outcome: 'skipped' }), false);
  assert.equal(relevant({ nodeId: 'other.py::a' }), false);
  assert.equal(relevantFailure(kill([]), 't.py', 'mini/limits.py', tests), false);
  assert.equal(relevantFailure(evidence(), 't.py', 'mini/limits.py', tests), false);
});

await test('test outcomes combine all phases', () => {
  const phases = (id: string, ...outcomes: ('passed' | 'failed' | 'skipped')[]) =>
    outcomes.map((outcome, index) => ({
      ...failure,
      nodeId: id,
      outcome,
      phase: (['setup', 'call', 'teardown'] as const)[index] ?? 'teardown',
    }));
  const nodeIds = ['pass', 'skip', 'fail', 'teardown', 'unfinished'];
  const outcomes = testOutcomes({
    exitCode: 1,
    collected: nodeIds.length,
    nodeIds,
    collectionErrors: [],
    timeouts: [],
    doctestsOutsideScope: [],
    testLines: {},
    imports: {},
    importsInsideCopy: true,
    reports: [
      ...phases('pass', 'passed', 'passed', 'passed'),
      ...phases('skip', 'skipped', 'passed'),
      ...phases('fail', 'passed', 'failed', 'passed'),
      ...phases('teardown', 'passed', 'passed', 'failed'),
      ...phases('unfinished', 'passed'),
    ],
  });
  assert.deepEqual(outcomes, {
    pass: 'passed',
    skip: 'skipped',
    fail: 'failed',
    teardown: 'failed',
    unfinished: 'incomplete',
  });
});

await test('mutant IDs are stable and depend on every part of their identity', () => {
  const mutation = {
    kind: 'comparison',
    line: 3,
    column: 7,
    original: '<',
    replacement: '<=',
  } as const;
  const id = mutantId('sha', 'a.py', mutation, 'config');
  assert.match(id, /^m-[0-9a-f]{24}$/);
  assert.equal(mutantId('sha', 'a.py', { ...mutation }, 'config'), id);
  const others = [
    mutantId('other', 'a.py', mutation, 'config'),
    mutantId('sha', 'b.py', mutation, 'config'),
    mutantId('sha', 'a.py', mutation, 'other'),
    mutantId('sha', 'a.py', { ...mutation, line: 4 }, 'config'),
    mutantId('sha', 'a.py', { ...mutation, column: 8 }, 'config'),
    mutantId('sha', 'a.py', { ...mutation, replacement: '>' }, 'config'),
  ];
  assert.equal(new Set([id, ...others]).size, 7);
  const config = loadTargetConfig('boltons');
  assert.notEqual(
    testConfigurationHash(config),
    testConfigurationHash({ ...config, doctestModules: false }),
  );
  assert.equal(moduleName(config, 'boltons/mathutils.py'), 'boltons.mathutils');
  assert.equal(moduleName({ ...config, importRoot: 'src' }, 'src/pkg/a/b.py'), 'pkg.a.b');
});

await test('doctests are scoped to the selected declared modules, never to test files', () => {
  const config = loadTargetConfig('more-itertools');
  const target = new PinnedTarget(config, '/data', '/venv/bin/python');
  const scope = (selection: string[], doctestModules = true) =>
    pytestCommand(target, { ...config, doctestModules }, selection, true).filter((item) =>
      item.startsWith('--doctest'),
    );
  const suite = [...config.tests, ...config.modules];
  assert.deepEqual(scope(suite), [
    '--doctest-modules',
    ...config.modules.map((item) => `--doctest-path=${item}`),
  ]);
  // A verification run of one generated test file collects no doctests at all.
  assert.deepEqual(scope(['tests/test_generated.py']), []);
  assert.deepEqual(scope(suite, false), []);
});

await test('sampling is seeded, distinct and proportional to modules and operators', () => {
  const candidates = Array.from({ length: 100 }, (_, index): Mutant => {
    const kind = index % 2 === 0 ? 'comparison' : 'boolean-operand-removal';
    return {
      id: `m-${String(index)}`,
      file: index < 80 ? 'large.py' : 'small.py',
      kind,
      function: 'f',
      line: index + 1,
      column: 0,
      sourceLine: '',
      original: '<',
      replacement: '<=',
      mutatedHash: '',
      rule: null,
    };
  });
  const sample = stratifiedSample(candidates, 20, 5);
  assert.deepEqual(stratifiedSample([...candidates].reverse(), 20, 5), sample);
  assert.notDeepEqual(stratifiedSample(candidates, 20, 6), sample);
  assert.equal(new Set(sample.map((item) => item.id)).size, 20);
  assert.equal(sample.filter((item) => item.file === 'large.py').length, 16);
  assert.equal(sample.filter((item) => item.kind === 'comparison').length, 10);
  assert.equal(stratifiedSample(candidates, 200, 5).length, 100);
});

await test('percentiles use nearest rank and projections add up', () => {
  assert.equal(percentile([4, 1, 3, 2], 0.5), 2);
  assert.equal(percentile([10, 1, 2, 3, 4, 5, 6, 7, 8, 9], 0.9), 9);
  assert.throws(() => percentile([], 0.5), /No measurements/);
  const item = { executionHours: 5, survivorHours: 4 } as Projection;
  const enough = combineProjections([item]);
  assert.deepEqual([enough.projectedHours, enough.sufficient, enough.shortfallHours], [9, true, 0]);
  const short = combineProjections([{ ...item, survivorHours: null }]);
  assert.deepEqual(
    [short.projectedHours, short.sufficient, short.shortfallHours, short.survivorWorkKnown],
    [5, false, 3.75, false],
  );
});

await test('an experiment and its ledger event are stored together or not at all', (t) => {
  const store = new StateStore(':memory:');
  t.after(() => {
    store.close();
  });
  store.createRun(sampleRun());
  const [, event] = progress();
  store.recordExperiment(experiment(), event);
  assert.throws(() => {
    store.recordExperiment({ ...experiment(), status: 'completed' }, event);
  }, /UNIQUE/);
  assert.equal(store.getExperiment('experiment-1')?.status, 'pending');
  assert.equal(store.listEvents('run-1').length, 1);
  assert.throws(() => {
    store.recordExperiment(experiment(), { ...event, id: 'other', runId: 'run-2' });
  }, /mismatch/);
});
