import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { atomicWrite, hash, readJson, readText, writeJson } from '../evidence/files.js';
import { testEnvironment } from '../execution/environment.js';
import { commandSucceeded, runCommand, sanitizeText } from '../execution/process.js';
import {
  caseSchema,
  GENERATED_FILE,
  pytestReportSchema,
  type Candidate,
  type PytestReport,
  type TestCaseEvidence,
} from './contracts.js';

export const PROJECT_ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const PYTHON = join(PROJECT_ROOT, '.venv/bin/python');
export const DRIVER = join(PROJECT_ROOT, 'python/nightproof_driver.py');
export function pythonIdentity(): string {
  const stat = statSync(PYTHON);
  return hash(JSON.stringify({ executable: PYTHON, size: stat.size, mtime: stat.mtimeMs }));
}
export async function pythonJson<T>(
  operation: 'plan' | 'validate' | 'enumerate' | 'apply' | 'context' | 'function_spans',
  input: unknown,
  schema: z.ZodType<T>,
  options: {
    driver?: string;
    timeoutMs?: number;
    maxOutputBytes?: number;
    decode?: (stdout: string) => string;
  } = {},
): Promise<T> {
  const { driver = DRIVER, timeoutMs = 10000, maxOutputBytes = 512 * 1024, decode } = options;
  const home = mkdtempSync(join(tmpdir(), 'nightproof-driver-'));
  try {
    const result = await runCommand({
      command: PYTHON,
      args: [driver, operation],
      cwd: PROJECT_ROOT,
      env: testEnvironment(home),
      timeoutMs,
      maxOutputBytes,
      input: JSON.stringify(input),
    });
    if (!commandSucceeded(result)) throw new Error(`Python ${operation} rejected the input`);
    const reply = decode ? decode(result.stdout) : result.stdout;
    return schema.parse(JSON.parse(reply) as unknown);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** A sanitized pytest report, or null when it is missing or malformed. */
export function readReport<T extends PytestReport>(path: string, schema: z.ZodType<T>): T | null {
  if (!existsSync(path)) return null;
  try {
    const report = readJson(path, schema);
    return {
      ...report,
      collectionErrors: report.collectionErrors.map(sanitizeText),
      reports: report.reports.map((item) => ({
        ...item,
        exceptionMessage:
          item.exceptionMessage === null ? null : sanitizeText(item.exceptionMessage),
      })),
    };
  } catch {
    return null;
  }
}

export interface CaseInput {
  directory: string;
  name: string;
  source: string;
  tests: string;
  generated?: string;
  selection: string[];
  timeoutMs: number;
}
export async function executeCase(input: CaseInput): Promise<TestCaseEvidence> {
  if (!/^[a-z0-9-]+$/.test(input.name)) throw new Error('Invalid evidence case name');
  const fingerprint = hash(
    JSON.stringify({
      source: input.source,
      tests: input.tests,
      generated: input.generated ?? null,
      selection: input.selection,
      driver: hash(readText(DRIVER)),
      dependencies: hash(readText(join(PROJECT_ROOT, 'requirements-dev.txt'))),
      python: pythonIdentity(),
      timeout: input.timeoutMs,
      environment: 'minimal-v1',
    }),
  );
  const evidencePath = join(input.directory, 'cases', `${input.name}.json`);
  if (existsSync(evidencePath)) {
    const cached = readJson(evidencePath, caseSchema);
    if (cached.fingerprint !== fingerprint)
      throw new Error('Test evidence inputs changed; start a new run');
    return cached;
  }
  mkdirSync(join(input.directory, 'work'), { recursive: true, mode: 0o700 });
  const work = mkdtempSync(join(input.directory, 'work', `${input.name}-`));
  const home = mkdtempSync(join(tmpdir(), 'nightproof-pytest-'));
  try {
    const files: Record<string, string> = {
      'eligibility.py': input.source,
      'test_eligibility.py': input.tests,
    };
    if (input.generated !== undefined) files[GENERATED_FILE] = input.generated;
    for (const [name, content] of Object.entries(files)) atomicWrite(join(work, name), content);
    const reportPath = join(work, 'report.json');
    const command = await runCommand({
      command: PYTHON,
      args: [DRIVER, 'pytest', '--', ...input.selection],
      cwd: work,
      env: testEnvironment(home),
      timeoutMs: input.timeoutMs,
    });
    const report = readReport(reportPath, pytestReportSchema);
    const sourceIntact =
      Object.entries(files).every(([name, content]) => {
        const path = join(work, name);
        return existsSync(path) && lstatSync(path).isFile() && readText(path) === content;
      }) && readdirSync(work).every((name) => name === 'report.json' || Object.hasOwn(files, name));
    const result = { name: input.name, fingerprint, command, report, sourceIntact };
    writeJson(evidencePath, result);
    return result;
  } finally {
    rmSync(work, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
}

export function structurallyValid(evidence: TestCaseEvidence): boolean {
  const { command, report } = evidence;
  if (
    !evidence.sourceIntact ||
    command.spawnError !== null ||
    command.timedOut ||
    command.outputLimitExceeded ||
    command.signal !== null ||
    report === null ||
    report.exitCode !== command.exitCode ||
    report.collectionErrors.length !== 0 ||
    report.collected < 1 ||
    report.nodeIds.length !== report.collected ||
    new Set(report.nodeIds).size !== report.collected ||
    report.reports.length !== report.collected * 3
  )
    return false;
  return report.nodeIds.every((id) =>
    ['setup', 'call', 'teardown'].every(
      (phase) =>
        report.reports.filter((entry) => entry.nodeId === id && entry.phase === phase).length === 1,
    ),
  );
}
/** Order-independent and locale-independent equality of two duplicate-free ID lists. */
function sameIds(expected: readonly string[], actual: readonly string[]): boolean {
  const ids = new Set(actual);
  return (
    expected.length === actual.length &&
    new Set(expected).size === ids.size &&
    expected.every((id) => ids.has(id))
  );
}
export function allPassed(evidence: TestCaseEvidence, expectedIds?: readonly string[]): boolean {
  if (
    !structurallyValid(evidence) ||
    !commandSucceeded(evidence.command) ||
    evidence.report === null
  )
    return false;
  if (expectedIds && !sameIds(expectedIds, evidence.report.nodeIds)) return false;
  return evidence.report.reports.every(
    (entry) => entry.outcome === 'passed' && entry.exceptionType === null,
  );
}
export function assertionKilled(evidence: TestCaseEvidence, candidate?: Candidate): boolean {
  if (!structurallyValid(evidence) || evidence.command.exitCode !== 1 || evidence.report === null)
    return false;
  const failures = evidence.report.reports.filter((entry) => entry.outcome !== 'passed');
  if (failures.length !== 1) return false;
  const failure = failures[0];
  if (
    !failure ||
    failure.phase !== 'call' ||
    failure.outcome !== 'failed' ||
    failure.exceptionType !== 'AssertionError'
  )
    return false;
  if (!candidate) return true;
  return (
    evidence.report.collected === 1 &&
    evidence.report.nodeIds[0] === candidate.testId &&
    failure.nodeId === candidate.testId &&
    failure.path !== null &&
    basename(resolve(failure.path)) === GENERATED_FILE &&
    failure.line === candidate.assertionLine
  );
}
