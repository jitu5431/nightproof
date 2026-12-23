import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hash } from '../../src/evidence/files.js';
import { outcomesHash } from '../../src/target/cases.js';
import type { TestOutcome } from '../../src/target/contracts.js';

/** Not a real home folder. */
export const HOME = '/Users/fixture-home';
export const SESSION = `sess_${'ab12'.repeat(4)}`;
export const ASKED = 'm-aaaaaaaaaaaaaaaaaaaaaaaa';
const SIDE = 'm-bbbbbbbbbbbbbbbbbbbbbbbb';
export const KILLED = 'm-cccccccccccccccccccccccc';
const INVALID = 'm-dddddddddddddddddddddddd';
const BATCH = 'demo-1-mini-b001';
const at = (second: number): string => new Date(Date.UTC(2026, 0, 1) + second * 1000).toISOString();

const TEST_FILE = 'tests/test_nightproof_a.py';
const SOURCE = 'def test_new():\n    assert True\n';
const PATCH = `+++ b/${TEST_FILE}\n`;
const baseline: Record<string, TestOutcome> = { 'tests/test_a.py::test_old': 'passed' };

const counts = (passed: number, failed: number) => ({ passed, failed, skipped: 0, incomplete: 0 });
function testCase(name: string, exitCode: number, outcomes: Record<string, TestOutcome>) {
  return {
    name,
    fingerprint: 'f',
    selection: ['tests/test_a.py', TEST_FILE],
    command: {
      command: ['/usr/bin/sandbox-exec', '-f', `${HOME}/a.sb`],
      cwd: `${HOME}/work`,
      startedAt: at(0),
      finishedAt: at(1),
      durationMs: 1000,
      exitCode,
      signal: null,
      timedOut: false,
      outputLimitExceeded: false,
      spawnError: null,
      stdout: '',
      stderr: '',
    },
    elapsedMs: 1000,
    sandbox: { version: 'v', profileHash: 'a'.repeat(64) },
    sourceIntact: true,
    report: {
      exitCode,
      collected: 1,
      counts: exitCode === 0 ? counts(1, 0) : counts(0, 1),
      outcomesHash: outcomesHash(outcomes),
      collectionErrors: [],
      timeouts: [],
      imports: {},
      importsInsideCopy: true,
      problems: [],
    },
  };
}

function events(): Record<string, unknown>[] {
  const about = { batchId: BATCH, target: 'mini' };
  const end = (mutantId: string, stage: string, outcome: string, durationMs: number) => ({
    kind: 'experiment-end',
    ...about,
    mutantId,
    stage,
    outcome,
    outcomeClass: outcome === 'invalid' ? 'other-invalid' : outcome,
    durationMs,
  });
  return [
    { kind: 'process-start', command: '~/node' },
    { kind: 'window-start' },
    { kind: 'batch-start', ...about },
    end(ASKED, 'existing-suite', 'survived', 1000),
    end(SIDE, 'existing-suite', 'survived', 1000),
    end(KILLED, 'existing-suite', 'killed', 1000),
    end(INVALID, 'existing-suite', 'invalid', 500),
    { kind: 'model-call-started', mutantId: ASKED },
    { kind: 'model-call-finished', mutantId: ASKED, outcome: 'generated', durationMs: 100 },
    { kind: 'candidate-verified', ...about, mutantId: ASKED, accepted: true, durationMs: 50 },
    end(ASKED, 'remeasure', 'killed', 200),
    end(SIDE, 'remeasure', 'killed', 200),
    { kind: 'batch-end', ...about, outcome: 'completed' },
    { kind: 'window-end' },
    { kind: 'campaign-closed' },
  ].map((event, index) => ({ sequence: index + 1, timestamp: at(index), ...event }));
}

/** The same log with a refused first start, and a supervisor that died during one experiment. */
function interruptedEvents(): Record<string, unknown>[] {
  const supervisor = (command: string) => ({ kind: 'process-start', role: 'supervisor', command });
  const about = {
    batchId: BATCH,
    target: 'mini',
    mutantId: KILLED,
    experimentId: `${BATCH}:${KILLED}`,
    stage: 'existing-suite',
  };
  const check = (passed: boolean) => ({ kind: 'preflight-check', check: 'ac-power', passed });
  const log = events().flatMap((event) => {
    if (event['kind'] === 'process-start') return [];
    if (event['mutantId'] !== KILLED) return [event];
    return [
      { kind: 'experiment-start', ...about, attempt: 1 },
      { kind: 'supervisor-lost', supervisorPid: 10 },
      supervisor('node cli supervise demo-1'),
      { kind: 'lock-takeover', pid: 20, previousPid: 10 },
      {
        kind: 'interruption-preserved',
        batchId: BATCH,
        mutantId: KILLED,
        evidence: `experiments/${KILLED}/interrupted-1`,
      },
      { kind: 'experiment-interrupted', ...about, attempt: 1 },
      { kind: 'experiment-start', ...about, attempt: 2 },
      { ...event, ...about },
    ];
  });
  return [
    supervisor('node cli supervise demo-1 --start'),
    check(false),
    { kind: 'lock-released' },
    supervisor('node cli supervise demo-1 --start'),
    check(true),
    { kind: 'campaign-created' },
    ...log,
  ].map((event, index) => ({ ...event, sequence: index + 1, timestamp: at(index) }));
}

/** A tiny stored campaign: four mutants, one model call and one accepted test. */
export function evidenceFixture(dataDir: string, interrupted = false): void {
  const write = (path: string, content: unknown): void => {
    mkdirSync(dirname(join(dataDir, path)), { recursive: true });
    const text = typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`;
    writeFileSync(join(dataDir, path), text);
  };
  const campaign = 'campaigns/demo-1';
  const log = interrupted ? interruptedEvents() : events();
  write(
    `${campaign}/campaign-events.jsonl`,
    log.map((event) => `${JSON.stringify(event)}\n`).join(''),
  );
  write(`${campaign}/campaign-summary.json`, {
    events: log.length - 1,
    acceptedTests: 1,
    productiveMinutes: 0.05,
  });
  write(`${campaign}/campaign.json`, {
    id: 'demo-1',
    commit: 'c',
    driverHash: 'd',
    windowStartedAt: at(1),
    windowEndsAt: at(10),
    config: {
      targets: ['mini'],
      sonar: { mode: 'snapshot', target: 'mini', snapshotId: 'snap-1' },
    },
  });
  write(`${campaign}/queue.json`, {});
  write(`${campaign}/exclusions.json`, [{ mutants: ['m-old'] }]);
  write(`${campaign}/sonar-decisions.json`, {});
  write(`${campaign}/priorities.json`, [
    { mutantId: ASKED, tier: 1 },
    ...[SIDE, KILLED, INVALID].map((mutantId) => ({ mutantId, tier: 2 })),
  ]);
  write(`${campaign}/omega-journal.jsonl`, '{"step":1}\n');
  write(`${campaign}/preflight/1/proof.json`, { path: `${HOME}/x`, original: '~/y' });
  write(`${campaign}/processes.json`, []);
  write(`${campaign}/ledger.sqlite`, 'binary');
  write(`${campaign}/ledger.sqlite-wal`, '');
  write('sonar/mini/snap-1/snapshot.json', { id: 'snap-1' });

  const run = `runs/${BATCH}`;
  const result = (mutantId: string, outcome: string) => ({
    mutantId,
    outcome,
    reason: '',
    killedBy: [],
    executions: 1,
    durationMs: 1000,
  });
  write(`${run}/manifest.json`, {});
  write(`${run}/summary.json`, {
    runId: BATCH,
    evidence: 'real-third-party-target',
    completedAt: at(12),
    concurrency: 1,
    outcomes: { killed: 1, survived: 2, uncertain: 0, invalid: 1 },
    medianMs: 1,
    p90Ms: 1,
    survivalRate: 0.5,
    results: [
      result(ASKED, 'survived'),
      result(SIDE, 'survived'),
      result(KILLED, 'killed'),
      result(INVALID, 'invalid'),
    ],
    verdicts: [],
    modelCalls: [],
    survivorCyclesMs: [],
  });
  write(`${run}/baseline.json`, {
    commit: 'c',
    command: [`${HOME}/python`],
    startedAt: at(0),
    durationsMs: [1, 1],
    counts: counts(1, 0),
    outcomes: baseline,
    imports: {},
    cleanCopyUnchanged: true,
  });
  write(`${run}/LICENSE.mini`, 'Copyright author@upstream.invalid\r\n');
  write(`${run}/patches/${ASKED}.patch`, PATCH);
  write(`${run}/remeasure/r-1/result.json`, result(ASKED, 'killed'));
  write(`${run}/remeasure/r-2/result.json`, result(SIDE, 'killed'));
  write(`${run}/work/left/file.txt`, 'transient');
  write(`${run}/experiments/${KILLED}/existing-1.json`, { home: HOME });
  if (interrupted) {
    write(`${run}/experiments/${KILLED}/result.json`, result(KILLED, 'killed'));
    write(`${run}/experiments/${KILLED}/interrupted-1/interrupted.json`, { path: `${HOME}/w` });
    write(`${run}/experiments/${KILLED}/interrupted-1/mutant.diff`, 'diff\n');
  }
  const attempt = `${run}/experiments/${ASKED}/attempt-1`;
  write(`${attempt}/candidate.py`, SOURCE);
  write(`${attempt}/candidate.json`, {
    source: SOURCE,
    sourceHash: hash(SOURCE),
    origin: 'tirion',
    usage: {},
    tests: { testNames: ['test_new'], assertions: [[2, 2]] },
  });
  write(`${attempt}/verdict.json`, {
    accepted: true,
    reason: '',
    decidedAt: at(9),
    verificationMs: 50,
    testFile: TEST_FILE,
    testHash: hash(SOURCE),
    patchHash: hash(PATCH),
    licence: '',
  });
  write(`${attempt}/generation.prompt.txt`, 'Write a test for ~x.\n');
  write(`${attempt}/generation.command.json`, {
    cwd: `${HOME}/writer`,
    stdout: JSON.stringify({
      session_id: SESSION,
      configured_model: 'model',
      permissions: { mode: 'fail-on-ask', auto_approved: 0, denied: 0 },
      tools: { calls: 0 },
      effective_restrictions: { deny_patterns: ['*'], no_subagents: true },
    }),
    stderr: `first\n${SESSION}\n`,
  });
  const passed: Record<string, TestOutcome> = { [`${TEST_FILE}::test_new`]: 'passed' };
  for (const repeat of ['1', '2', '3']) {
    write(
      `${attempt}/cases/generated-original-${repeat}.json`,
      testCase(`generated-original-${repeat}`, 0, passed),
    );
    write(`${attempt}/cases/generated-original-${repeat}.sb`, `(allow "${HOME}/copy")\n`);
  }
  for (const repeat of ['1', '2'])
    write(
      `${attempt}/cases/generated-mutant-${repeat}.json`,
      testCase(`generated-mutant-${repeat}`, 1, {}),
    );
  write(
    `${attempt}/cases/complete-original.json`,
    testCase('complete-original', 0, { ...baseline, ...passed }),
  );
}
