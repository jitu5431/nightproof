import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { hash, readJson, readText } from '../evidence/files.js';
import { SANDBOX_EXEC } from '../execution/sandbox.js';
import { outcomesHash } from '../target/cases.js';
import { byCodeUnit } from '../target/checkout.js';
import {
  baselineSchema,
  candidateFileSchema,
  targetCaseSchema,
  type TargetCaseEvidence,
} from '../target/contracts.js';
import { restoreText, type PrivateMapping } from './clean.js';
import {
  MANIFEST,
  manifestSchema,
  mappingPath,
  NOTICE,
  REVERSIBILITY,
  SANITISATION,
  type Manifest,
} from './export.js';
import {
  computeFacts,
  readEventLog,
  storedBatches,
  storedRemeasurement,
  storedVerdict,
  type Facts,
} from './facts.js';
import { interruptionProblems } from './recovery.js';
import { listFiles } from './select.js';

/** Facts stated in the documentation, written down independently of this code. */
export const expectedSchema = z.object({
  /** Compared with the same names in the computed facts. */
  expected: z.record(z.string(), z.unknown()),
  /** Mutants that an earlier, failed run had planned under other IDs. */
  plannedEarlier: z
    .object({
      note: z.string(),
      mutants: z.array(z.string()),
      killed: z.int(),
      survived: z.int(),
      modelCalls: z.int(),
      seconds: z.number(),
    })
    .optional(),
  /** Statements whose source is not part of the export, so this check cannot confirm them. */
  notRecomputable: z.array(z.string()),
});
export type Expected = z.infer<typeof expectedSchema>;

export interface CheckReport {
  passed: boolean;
  problems: string[];
  counts: Record<string, number>;
  facts: Facts;
  notRecomputable: string[];
}

export function differences(expected: unknown, actual: unknown, path = ''): string[] {
  if (expected !== null && typeof expected === 'object' && !Array.isArray(expected)) {
    const other = (actual ?? {}) as Record<string, unknown>;
    return Object.entries(expected).flatMap(([key, value]) =>
      differences(value, other[key], path === '' ? key : `${path}.${key}`),
    );
  }
  if (JSON.stringify(expected) === JSON.stringify(actual)) return [];
  return [`${path}: expected ${JSON.stringify(expected)}, computed ${JSON.stringify(actual)}`];
}

type Problem = (text: string) => void;

function checkFiles(folder: string, manifest: Manifest, problem: Problem): void {
  const known = new Set(manifest.files.map((file) => file.path));
  for (const path of listFiles(folder, ''))
    if (!known.has(path) && ![MANIFEST, SANITISATION, NOTICE, REVERSIBILITY].includes(path))
      problem(`${path}: not in the manifest`);
  for (const { path, exportedSha256, originalSha256, rules } of manifest.files) {
    if (!existsSync(join(folder, path))) {
      problem(`${path}: missing`);
      continue;
    }
    const digest = createHash('sha256')
      .update(readFileSync(join(folder, path)))
      .digest('hex');
    if (digest !== exportedSha256) problem(`${path}: hash differs from the manifest`);
    if (Object.keys(rules).length === 0 && exportedSha256 !== originalSha256)
      problem(`${path}: changed without a rule`);
  }
}

/** The log itself, and its agreement with every batch, remeasurement and stored summary. */
function checkEvents(folder: string, manifest: Manifest, problem: Problem): void {
  const events = readEventLog(folder);
  events.forEach((event, index) => {
    if (event.sequence !== index + 1) problem(`event ${String(index + 1)}: sequence is broken`);
    const previous = events[index - 1];
    if (previous && Date.parse(event.timestamp) < Date.parse(previous.timestamp))
      problem(`event ${String(event.sequence)}: earlier than the one before`);
  });
  const ends = events.filter((event) => event.kind === 'experiment-end');
  const first = ends.filter((event) => event.stage === 'existing-suite');
  const outcomes = new Map(first.map((event) => [event.mutantId ?? '', event]));
  if (outcomes.size !== first.length) problem('a mutant has more than one existing-suite result');
  let stored = 0;
  for (const { batch, summary } of storedBatches(folder))
    for (const result of summary.results) {
      stored++;
      const event = outcomes.get(result.mutantId);
      if (event?.batchId !== batch || event.outcome !== result.outcome)
        problem(`${batch}: ${result.mutantId} differs from the event log`);
    }
  if (stored !== first.length) problem('the batches and the event log have different results');
  const key = (id: string | null | undefined, outcome: string | undefined): string =>
    `${id ?? ''}:${outcome ?? ''}`;
  const logged = ends
    .filter((event) => event.stage === 'remeasure')
    .map((event) => key(event.mutantId, event.outcome))
    .sort(byCodeUnit);
  const measured = manifest.files
    .filter((file) => file.category === 'remeasurement')
    .map((file) => storedRemeasurement(folder, file.path))
    .map((result) => key(result.mutantId, result.outcome))
    .sort(byCodeUnit);
  if (JSON.stringify(logged) !== JSON.stringify(measured))
    problem('the remeasurements and the event log differ');
  const summary = readJson(
    join(folder, 'campaign-summary.json'),
    z.object({ events: z.int(), acceptedTests: z.int(), productiveMinutes: z.number() }),
  );
  // The summary is computed just before the event that closes the campaign.
  const closed = events.findIndex((event) => event.kind === 'campaign-closed');
  if (summary.events !== closed) problem('the stored summary counts other events');
}

function caseProblem(evidence: TargetCaseEvidence, exitCode: 0 | 1): string | null {
  const { command, report, sandbox, sourceIntact } = evidence;
  if (command.command[0] !== SANDBOX_EXEC) return 'did not run in the sandbox';
  if (!/^[0-9a-f]{64}$/.test(sandbox?.profileHash ?? '')) return 'has no sandbox profile hash';
  if (command.timedOut || command.signal !== null || report === null) return 'did not finish';
  if (report.timeouts.length > 0) return 'has a test timeout';
  if (report.collectionErrors.length > 0) return 'has a collection error';
  if (!sourceIntact || !report.importsInsideCopy) return 'did not test the intended copy';
  if (command.exitCode !== exitCode || report.exitCode !== exitCode) return 'has another result';
  const { failed, passed } = report.counts;
  if (exitCode === 0 ? failed !== 0 || passed === 0 : failed === 0) return 'has other counts';
  return null;
}

/** Prove each accepted test again from its own stored cases. Returns how many were checked. */
function checkAccepted(folder: string, manifest: Manifest, problem: Problem): number {
  const verdicts = manifest.files.filter((file) => file.path.endsWith('/verdict.json'));
  const patches = new Set(
    manifest.files.filter((file) => file.category === 'patch').map((file) => file.path),
  );
  let count = 0;
  for (const { path } of verdicts) {
    const verdict = storedVerdict(folder, path);
    if (!verdict.accepted) continue;
    count++;
    const attempt = dirname(path);
    const [batches = '', batch = '', , mutant = ''] = path.split('/');
    const wrong = (text: string): void => {
      problem(`${mutant}: ${text}`);
    };
    const source = readText(join(folder, attempt, 'candidate.py'));
    const candidate = readJson(join(folder, attempt, 'candidate.json'), candidateFileSchema);
    if (hash(source) !== verdict.testHash || candidate.source !== source)
      wrong('the test differs from its verdict');
    const patch = `${batches}/${batch}/patches/${mutant}.patch`;
    if (!patches.delete(patch) || hash(readText(join(folder, patch))) !== verdict.patchHash)
      wrong('the patch differs from its verdict');
    const run = (name: string, exitCode: 0 | 1): TargetCaseEvidence | null => {
      const file = join(folder, attempt, 'cases', `${name}.json`);
      if (!existsSync(file)) {
        wrong(`${name} is missing`);
        return null;
      }
      const evidence = readJson(file, targetCaseSchema);
      const reason = caseProblem(evidence, exitCode);
      if (reason !== null) wrong(`${name} ${reason}`);
      if (!evidence.selection.includes(verdict.testFile)) wrong(`${name} did not run the test`);
      return evidence;
    };
    for (const repeat of ['1', '2', '3']) run(`generated-original-${repeat}`, 0);
    for (const repeat of ['1', '2']) run(`generated-mutant-${repeat}`, 1);
    const complete = run('complete-original', 0);
    const { outcomes } = readJson(join(folder, batches, batch, 'baseline.json'), baselineSchema);
    const expected = { ...outcomes };
    for (const name of candidate.tests?.testNames ?? [])
      expected[`${verdict.testFile}::${name}`] = 'passed';
    if (complete?.report?.outcomesHash !== outcomesHash(expected))
      wrong('the complete original suite had other outcomes');
  }
  for (const patch of patches) problem(`${patch}: belongs to no accepted test`);
  return count;
}

function checkPlanned(folder: string, planned: Expected['plannedEarlier']): string[] {
  if (!planned) return [];
  const events = readEventLog(folder).filter((event) =>
    planned.mutants.includes(event.mutantId ?? ''),
  );
  const ends = events.filter(
    (event) => event.kind === 'experiment-end' && event.stage === 'existing-suite',
  );
  const count = (outcome: string): number =>
    ends.filter((event) => event.outcome === outcome).length;
  const ms = ends.reduce((sum, event) => sum + (event.durationMs ?? 0), 0);
  return differences(
    { ran: planned.mutants.length, ...planned, note: null, mutants: null },
    {
      ran: ends.length,
      killed: count('killed'),
      survived: count('survived'),
      modelCalls: events.filter((event) => event.kind === 'model-call-started').length,
      seconds: Number((ms / 1000).toFixed(1)),
      note: null,
      mutants: null,
    },
    'plannedEarlier',
  );
}

/** Check an exported campaign from its own files. Nothing outside the folder is read. */
export function checkExport(folder: string, expected: Expected | null): CheckReport {
  const problems: string[] = [];
  const problem: Problem = (text) => problems.push(text);
  const manifest = readJson(join(folder, MANIFEST), manifestSchema);
  checkFiles(folder, manifest, problem);
  const facts = computeFacts(folder);
  checkEvents(folder, manifest, problem);
  problems.push(
    ...interruptionProblems(
      readEventLog(folder),
      new Set(manifest.files.map((file) => file.path)),
      (path) => storedRemeasurement(folder, path).outcome,
    ),
  );
  const accepted = checkAccepted(folder, manifest, problem);
  problems.push(
    ...differences({ acceptedTests: { total: accepted } }, facts),
    ...differences(expected?.expected ?? {}, facts),
    ...checkPlanned(folder, expected?.plannedEarlier),
  );
  return {
    passed: problems.length === 0,
    problems,
    counts: {
      files: manifest.files.length,
      events: readEventLog(folder).length,
      acceptedTestsProven: accepted,
      expectedFacts: leaves(expected?.expected ?? {}),
    },
    facts,
    notRecomputable: expected?.notRecomputable ?? [],
  };
}
function leaves(value: unknown): number {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return 1;
  return Object.values(value).reduce<number>((sum, item) => sum + leaves(item), 0);
}

/** Local only: rebuild every original and compare it with the hash in the manifest. */
export function checkReversible(
  folder: string,
  home: string,
  privateDir: string,
): { files: number; restored: number; failed: string[] } {
  const manifest = readJson(join(folder, MANIFEST), manifestSchema);
  const mapping: PrivateMapping = readJson(
    mappingPath(privateDir, manifest.campaign),
    z.object({
      sessions: z.record(z.string(), z.string()),
      tildes: z.record(z.string(), z.string()),
    }),
  );
  const failed = manifest.files
    .filter(
      ({ path, rules, originalSha256 }) =>
        hash(restoreText(readText(join(folder, path)), rules, home, mapping, path)) !==
        originalSha256,
    )
    .map((file) => file.path);
  return { files: manifest.files.length, restored: manifest.files.length - failed.length, failed };
}
