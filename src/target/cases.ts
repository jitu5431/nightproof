import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { z } from 'zod';
import { atomicWrite, hash, readJson, readText, writeJson } from '../evidence/files.js';
import { testEnvironment } from '../execution/environment.js';
import { runCommand } from '../execution/process.js';
import { SANDBOX_VERSION, sandboxProfile, type SandboxPolicy } from '../execution/sandbox.js';
import { DRIVER, PROJECT_ROOT, pythonJson, readReport } from '../experiment/python.js';
import {
  byCodeUnit,
  digestTree,
  sameTree,
  type PinnedTarget,
  type TreeDigest,
} from './checkout.js';
import type { TargetConfig } from './config.js';
import {
  targetCaseSchema,
  targetReportSchema,
  type Baseline,
  type GeneratedTests,
  type MutantResult,
  type TargetCaseEvidence,
  type TargetReport,
  type TestOutcome,
} from './contracts.js';

export const SANDBOX_DEFECT = 'the sandbox did not start';
const TEMPORARY = '.nightproof-tmp';
export const TARGET_DRIVER = join(PROJECT_ROOT, 'python/nightproof_target.py');
export function driverHash(): string {
  return hash(readText(DRIVER) + readText(TARGET_DRIVER));
}

/** Ask the target driver about source text, which it parses but never executes. */
export function targetJson<T>(
  operation: 'enumerate' | 'apply' | 'context' | 'validate',
  input: unknown,
  schema: z.ZodType<T>,
): Promise<T> {
  return pythonJson(operation, input, schema, {
    driver: TARGET_DRIVER,
    timeoutMs: 300000,
    maxOutputBytes: 32 * 1024 * 1024,
    decode: (stdout) => Buffer.from(stdout, 'base64').toString('utf8'),
  });
}

export function pytestCommand(
  target: PinnedTarget,
  config: TargetConfig,
  selection: readonly string[],
  confined: boolean,
): string[] {
  // Doctests come only from the selected declared modules, as upstream's own doctest loaders
  // do; docstrings in test files are never collected. No selected module means no doctests.
  const doctests = config.doctestModules
    ? config.modules.filter((item) => selection.includes(item))
    : [];
  return [
    target.python,
    TARGET_DRIVER,
    'pytest',
    ...(confined ? ['--confined'] : []),
    `--package=${config.package}`,
    `--import-root=${config.importRoot}`,
    `--timeout-ms=${String(config.perTestTimeoutMs)}`,
    ...(doctests.length > 0
      ? ['--doctest-modules', ...doctests.map((item) => `--doctest-path=${item}`)]
      : []),
    ...config.excludedTests.map((item) => `--deselect=${item.id}`),
    ...(config.pytestPlugins ?? []).map((item) => `--plugin=${item}`),
    '--',
    ...selection,
  ];
}

/** One outcome per collected test, across its setup, call and teardown. */
export function testOutcomes(report: TargetReport): Record<string, TestOutcome> {
  const outcomes: Record<string, TestOutcome> = {};
  for (const id of report.nodeIds) outcomes[id] = 'incomplete';
  for (const { nodeId, phase, outcome } of report.reports) {
    const current = outcomes[nodeId];
    if (outcome === 'failed') outcomes[nodeId] = 'failed';
    else if (outcome === 'skipped' && current !== 'failed') outcomes[nodeId] = 'skipped';
    else if (phase === 'call' && current === 'incomplete') outcomes[nodeId] = 'passed';
  }
  return outcomes;
}

export function outcomesHash(outcomes: Record<string, TestOutcome>): string {
  return hash(JSON.stringify(Object.entries(outcomes).sort(([a], [b]) => byCodeUnit(a, b))));
}

export function countOutcomes(outcomes: Record<string, TestOutcome>): Record<TestOutcome, number> {
  const counts = { passed: 0, failed: 0, skipped: 0, incomplete: 0 };
  for (const outcome of Object.values(outcomes)) counts[outcome]++;
  return counts;
}

function condense(report: TargetReport): NonNullable<TargetCaseEvidence['report']> {
  const outcomes = testOutcomes(report);
  const { exitCode, collected, collectionErrors, timeouts, imports, importsInsideCopy } = report;
  return {
    exitCode,
    collected,
    doctestsOutsideScope: report.doctestsOutsideScope,
    counts: countOutcomes(outcomes),
    outcomesHash: outcomesHash(outcomes),
    collectionErrors,
    timeouts,
    imports,
    importsInsideCopy,
    problems: report.reports
      .filter((item) => item.outcome !== 'passed')
      .map((item) => ({
        ...item,
        exceptionMessage: item.exceptionMessage?.slice(0, 2000) ?? null,
        testLine: report.testLines[item.nodeId] ?? null,
      })),
  };
}

export interface TargetCase {
  target: PinnedTarget;
  /** Null only for NightProof's own bundled test fixtures; the CLI always confines. */
  sandbox: SandboxPolicy | null;
  /** Holds the disposable copy while it runs. */
  workDirectory: string;
  evidencePath: string;
  name: string;
  cleanTree: TreeDigest;
  environmentHash: string;
  /** Files to replace or add in the copy. */
  changes: Record<string, string>;
  selection: string[];
  /** Receives the full report, which the stored evidence condenses. */
  onReport?: (report: TargetReport) => void;
}

/** Run selected tests once in a fresh pinned copy; an identical finished case is reused. */
export async function executeTargetCase(input: TargetCase): Promise<TargetCaseEvidence> {
  const { target, evidencePath, name, cleanTree, selection, sandbox } = input;
  const { config } = target;
  const changes = {
    ...(config.emptyPytestConfig ? { 'pytest.ini': '[pytest]\n' } : {}),
    ...input.changes,
  };
  const expected: TreeDigest = { ...cleanTree };
  for (const [path, content] of Object.entries(changes)) expected[path] = hash(content);
  const command = pytestCommand(target, config, selection, sandbox !== null);
  const fingerprint = hash(
    JSON.stringify({
      commit: config.commit,
      expected: Object.entries(expected).sort(([a], [b]) => byCodeUnit(a, b)),
      command,
      driver: driverHash(),
      environment: input.environmentHash,
      sandbox: sandbox === null ? 'bundled-fixture-unconfined' : SANDBOX_VERSION,
      timeout: config.caseTimeoutMs,
    }),
  );
  if (existsSync(evidencePath)) {
    const cached = readJson(evidencePath, targetCaseSchema);
    if (cached.fingerprint !== fingerprint)
      throw new Error('Test evidence inputs changed; start a new run');
    return cached;
  }
  const started = performance.now();
  mkdirSync(input.workDirectory, { recursive: true, mode: 0o700 });
  const work = realpathSync(mkdtempSync(join(input.workDirectory, `${name}-`)));
  // Inside the copy, so that the sandbox needs only one writable directory.
  const home = join(work, TEMPORARY);
  try {
    if (!sameTree(await target.export(work), cleanTree))
      throw new Error('The pinned copy differs from the planned clean tree');
    for (const [path, content] of Object.entries(changes)) atomicWrite(join(work, path), content);
    mkdirSync(home, { mode: 0o700 });
    const profile =
      sandbox &&
      sandboxProfile(sandbox, {
        copy: work,
        python: target.python,
        driver: join(PROJECT_ROOT, 'python'),
      });
    const profilePath = evidencePath.replace(/\.json$/, '.sb');
    if (profile !== null) atomicWrite(profilePath, profile);
    // Without a working wrapper nothing starts: there is no unconfined fallback.
    const [wrapper = '', ...wrapped] =
      sandbox === null ? command : [sandbox.wrapper, '-f', profilePath, ...command];
    const result = await runCommand({
      command: wrapper,
      args: wrapped,
      cwd: work,
      env: { ...testEnvironment(home), TZ: 'UTC', PYTHONHASHSEED: '0' },
      timeoutMs: config.caseTimeoutMs,
    });
    const report = readReport(join(work, 'report.json'), targetReportSchema);
    rmSync(join(work, 'report.json'), { force: true });
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
    if (report) input.onReport?.(report);
    const evidence: TargetCaseEvidence = {
      name,
      fingerprint,
      selection,
      command: result,
      sandbox: profile === null ? null : { version: SANDBOX_VERSION, profileHash: hash(profile) },
      sourceIntact: sameTree(digestTree(work), expected),
      report: report && condense(report),
      elapsedMs: performance.now() - started,
    };
    writeJson(evidencePath, evidence);
    return evidence;
  } finally {
    rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Why an execution proves nothing, or null when its test outcomes can be trusted. */
export function defect(evidence: TargetCaseEvidence): string | null {
  const { command, report } = evidence;
  if (
    evidence.sandbox &&
    report === null &&
    (command.spawnError !== null || /^sandbox-exec: /m.test(command.stderr))
  )
    return SANDBOX_DEFECT;
  if (command.timedOut) return 'the whole run timed out';
  if (command.outputLimitExceeded) return 'the output limit was exceeded';
  if (command.signal !== null || command.spawnError !== null) return 'the test process crashed';
  if (report === null || report.exitCode !== command.exitCode) return 'no valid test report';
  if (report.timeouts.length > 0) return `per-test timeout in ${report.timeouts.join(', ')}`;
  if (report.collectionErrors.length > 0) return 'test collection failed';
  if (!report.importsInsideCopy) return 'the package was not imported from the copy under test';
  if (!evidence.sourceIntact) return 'the tests changed files in the copy';
  if (report.exitCode !== 0 && report.exitCode !== 1) return 'pytest did not finish normally';
  if (report.counts.incomplete > 0) return 'some tests did not finish';
  return null;
}

/** The existing suite's verdict from one execution of a mutant. */
export function classify(
  evidence: TargetCaseEvidence,
  baseline: Record<string, TestOutcome>,
): Pick<MutantResult, 'outcome' | 'reason' | 'killedBy'> {
  const invalid = (reason: string) => ({ outcome: 'invalid' as const, reason, killedBy: [] });
  const reason = defect(evidence);
  const { report } = evidence;
  if (reason !== null || report === null) return invalid(reason ?? 'no valid test report');
  if (report.exitCode === 0 && report.outcomesHash === outcomesHash(baseline))
    return { outcome: 'survived', reason: 'every existing test kept its outcome', killedBy: [] };
  const killers = report.problems.filter(
    // The baseline has no failures. An expected failure that now passes also fails the suite.
    (item) => item.outcome === 'failed' && Object.hasOwn(baseline, item.nodeId),
  );
  if (killers.length === 0 || report.collected !== Object.keys(baseline).length)
    return invalid('test outcomes changed without a failing test');
  return {
    outcome: 'killed',
    reason: 'an existing test failed',
    killedBy: killers.map((item) => ({
      testId: item.nodeId,
      exceptionType: item.exceptionType,
      message: item.exceptionMessage?.slice(0, 500) ?? null,
    })),
  };
}

/** A kill must repeat with the same failing tests; anything else is uncertain. */
export function combine(
  first: ReturnType<typeof classify>,
  second: ReturnType<typeof classify>,
): ReturnType<typeof classify> {
  const failing = (result: ReturnType<typeof classify>): string =>
    JSON.stringify(result.killedBy.map((item) => item.testId));
  if (second.outcome === 'killed' && failing(first) === failing(second))
    return { ...first, reason: 'the same existing tests failed twice' };
  return { ...first, outcome: 'uncertain', reason: `the rerun differed: ${second.reason}` };
}

/** Whether every failure is an assertion of the generated file, or escaped the asserted call. */
export function relevantFailure(
  evidence: TargetCaseEvidence,
  file: string,
  mutatedFile: string,
  tests: GeneratedTests,
): boolean {
  if (defect(evidence) !== null || evidence.report?.exitCode !== 1) return false;
  const { problems } = evidence.report;
  return (
    problems.length > 0 &&
    problems.every(
      ({ outcome, phase, nodeId, exceptionType, path, testLine }) =>
        outcome === 'failed' &&
        phase === 'call' &&
        nodeId.startsWith(`${file}::`) &&
        testLine !== null &&
        tests.assertions.some(([start, end]) => testLine >= start && testLine <= end) &&
        (path === mutatedFile ||
          (path === file && ['AssertionError', 'Failed'].includes(exceptionType ?? ''))),
    )
  );
}

/** Evidence that the clean copy gives this exact set of outcomes. */
export function matches(evidence: TargetCaseEvidence, expected: Baseline['outcomes']): boolean {
  return (
    defect(evidence) === null &&
    evidence.report?.exitCode === 0 &&
    evidence.report.outcomesHash === outcomesHash(expected)
  );
}
