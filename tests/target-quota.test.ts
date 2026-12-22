import assert from 'node:assert/strict';
import test from 'node:test';
import type { CommandResult } from '../src/execution/process.js';
import { parseGeneration } from '../src/integrations/tirion.js';
import type { Mutant, TargetManifest, TargetSummary } from '../src/target/contracts.js';
import { detection } from '../src/target/engine.js';
import { nextAttemptAt, quotaRefusal, resetTime } from '../src/target/quota.js';
import { projectConservatively, spreadOverKinds, wilsonLower } from '../src/target/stats.js';

const now = Date.parse('2026-12-22T10:00:00.000Z');

await test('reset times are read from clock times, durations or not at all', () => {
  assert.equal(
    resetTime('quota exhausted; resets in 4d 11h (2026-12-27 04:02)', now),
    new Date(2026, 11, 27, 4, 2).toISOString(),
  );
  assert.equal(resetTime('resets in 1h 30m', now), '2026-12-22T11:30:00.000Z');
  assert.equal(resetTime('reset in 45 seconds', now), '2026-12-22T10:00:45.000Z');
  assert.equal(resetTime('try again later', now), null);
  assert.equal(resetTime('resets in a while', now), null);
  assert.equal(resetTime('resets in 2h; then retry in 5m', now), '2026-12-22T12:00:00.000Z');
  // Repetitive input must stay fast: the earlier pattern could backtrack exponentially.
  const started = performance.now();
  assert.notEqual(resetTime(`resets in ${'1d'.repeat(20000)}!`, now), undefined);
  assert.ok(performance.now() - started < 1000);
});

await test('only failed receipts that name a quota or rate limit are refusals', () => {
  const receipt = (error: string, change: Partial<CommandResult> = {}): CommandResult => ({
    command: ['fixture'],
    cwd: '/fixture',
    startedAt: '2026-12-22T10:00:00.000Z',
    finishedAt: '2026-12-22T10:00:00.000Z',
    durationMs: 1,
    exitCode: 1,
    signal: null,
    timedOut: false,
    outputLimitExceeded: false,
    spawnError: null,
    stdout: JSON.stringify({ exit_classification: 'failure', error }),
    stderr: '',
    ...change,
  });
  for (const error of [
    'quota exhausted',
    'HTTP 429',
    'Rate limited',
    'usage limit',
    'Too many requests',
  ])
    assert.equal(quotaRefusal(receipt(error))?.message, error);
  assert.equal(quotaRefusal(receipt('quota; resets in 1h'))?.resetsAt, '2026-12-22T11:00:00.000Z');
  assert.equal(quotaRefusal(receipt('authentication failed')), null);
  assert.equal(quotaRefusal(receipt('quota', { exitCode: 0 })), null);
  assert.equal(quotaRefusal(receipt('quota', { timedOut: true })), null);
  assert.equal(quotaRefusal(receipt('quota', { stdout: 'not json' })), null);
});

await test('the next attempt follows the stated reset or a doubling, bounded backoff', () => {
  const policy = {
    maxCallsPerHour: 1,
    backoffMs: 1000,
    maxBackoffMs: 3000,
    maxWaitMs: 0,
    maxRetries: 1,
  };
  const wait = (refusals: number, resetsAt: string | null): number =>
    Date.parse(nextAttemptAt(policy, refusals, resetsAt, now)) - now;
  assert.equal(wait(1, '2026-12-22T12:00:00.000Z'), 7200000);
  assert.deepEqual([wait(1, null), wait(2, null), wait(3, null)], [1000, 2000, 3000]);
  // A reset time in the past must not allow an immediate retry.
  assert.equal(wait(1, '2026-12-22T09:00:00.000Z'), 1000);
});

await test('an answer produced with a degraded sandbox or bypassed approvals is refused', () => {
  const reply = {
    final_text: 'x = 1',
    outcome: { status: 'completed' },
    exit_code: 0,
    exit_classification: 'success',
    model_steps: 1,
    tools: { calls: 0 },
    effective_restrictions: {
      deny_patterns: ['*'],
      max_model_requests: 1,
      no_subagents: true,
      no_memory_auto_save: true,
    },
  };
  assert.equal(parseGeneration(JSON.stringify(reply)).source, 'x = 1\n');
  for (const flag of ['sandbox_degraded', 'approval_bypass'])
    assert.throws(() => parseGeneration(JSON.stringify({ ...reply, [flag]: true })));
});

await test('survivors for generation are spread over the operators', () => {
  const survivor = (id: string, kind: Mutant['kind']): Mutant => ({
    id,
    kind,
    file: 'a.py',
    function: 'f',
    line: 1,
    column: 0,
    sourceLine: '',
    original: '',
    replacement: '',
    mutatedHash: '',
    rule: null,
  });
  const survivors = [
    ...['a', 'b', 'c'].map((id) => survivor(id, 'comparison')),
    survivor('d', 'arithmetic'),
    survivor('e', 'identity'),
  ];
  const chosen = spreadOverKinds(survivors, 3, 1);
  assert.equal(new Set(chosen.map((item) => item.kind)).size, 3);
  assert.deepEqual(spreadOverKinds([...survivors].reverse(), 3, 1), chosen);
  assert.equal(spreadOverKinds(survivors, 9, 1).length, 5);
});

await test('detection ignores uncertain and invalid results but reports them', () => {
  const item = (outcome: 'killed' | 'survived' | 'uncertain' | 'invalid', reason = '') => ({
    outcome,
    reason,
  });
  assert.deepEqual(
    detection([
      item('killed'),
      item('killed'),
      item('killed'),
      item('survived'),
      item('uncertain'),
      item('invalid', 'per-test timeout in a'),
      item('invalid', 'crashed'),
    ]),
    { killed: 3, survived: 1, uncertain: 1, invalid: 2, timeouts: 1, detection: 0.75 },
  );
  assert.equal(detection([]).detection, null);
});

await test('the conservative projection uses lower bounds and caps survivor work by safe calls', () => {
  assert.ok(Math.abs(wilsonLower(12, 30) - 0.2459) < 0.001);
  assert.equal(wilsonLower(0, 0), 0);
  assert.equal(wilsonLower(0, 30), 0);
  const manifest = {
    target: 'mini',
    commit: 'pin',
    runId: 'run',
    candidates: { total: 3602 },
    mutants: [{ id: 'a' }, { id: 'b' }],
  } as unknown as TargetManifest;
  const survivor = (resolution: string, verifiedAttempts: number, cycleMs: number | null) => ({
    resolution,
    verifiedAttempts,
    cycleMs,
  });
  const summary = {
    results: Array.from({ length: 30 }, (_, index) => ({
      outcome: index < 3 ? 'invalid' : 'killed',
      reason:
        ['the whole run timed out', 'per-test timeout in a', 'collection failed'][index] ?? '',
      durationMs: 15000,
    })),
    outcomes: { survived: 12 },
    medianMs: 2000,
    concurrency: 1,
    remeasure: { durationMs: 360000 },
    survivors: [
      survivor('accepted', 1, 10000),
      survivor('possibly-equivalent', 2, 20000),
      survivor('accepted', 1, 10000),
      survivor('deferred-quota', 0, null),
    ],
  } as unknown as TargetSummary;
  const capped = projectConservatively([{ manifest, summary }], 4);
  const [target] = capped.targets;
  assert.ok(target);
  assert.equal(target.executionHours, 2);
  assert.equal(target.beforeAfterHours, 0.1);
  // The run's own two mutants are used up; timeouts are reported but add no hours.
  assert.deepEqual([target.candidates, target.alreadyExecuted, target.remaining], [3602, 2, 3600]);
  assert.deepEqual(target.timeouts, { count: 2, measuredMs: 30000, projectedOverheadHours: 1 });
  const earlier = { ...manifest, mutants: [{ id: 'b' }, { id: 'c' }] } as unknown as TargetManifest;
  const others = [earlier, { ...earlier, target: 'other' }, { ...earlier, commit: 'old' }];
  const [less] = projectConservatively([{ manifest, summary }], 4, others).targets;
  assert.equal(less?.remaining, 3599);
  assert.equal(target.allowedCalls, 4);
  assert.equal(capped.pooled.medianCycleMs, 10000);
  assert.equal(capped.pooled.callsPerSurvivor, 4 / 3);
  assert.ok(Math.abs(target.survivorHours - (3 * 10000) / 3600000) < 1e-9);
  assert.ok(capped.projectedHoursWithoutCallCap > capped.projectedHours);
  assert.equal(capped.sufficient, false);
  // Execution alone excludes survivor work and the before/after stage.
  assert.equal(capped.executionOnlyHours, 2);
  assert.equal(capped.executionOnlySufficient, false);
  const slower = { ...summary, medianMs: 7250 };
  assert.equal(
    projectConservatively([{ manifest, summary: slower }], 0).executionOnlySufficient,
    true,
  );
  assert.ok(Math.abs(capped.shortfallHours + capped.projectedHours - 8.75) < 1e-9);
  assert.ok(Math.abs(capped.pooled.assumedEquivalentFraction - 1 / 3) < 1e-9);
  const uncapped = projectConservatively([{ manifest, summary }], 1e9);
  assert.ok(Math.abs(uncapped.projectedHours - uncapped.projectedHoursWithoutCallCap) < 1e-9);
  assert.throws(
    () => projectConservatively([{ manifest, summary: { ...summary, survivors: [] } }], 4),
    /No measured survivor/,
  );
});
