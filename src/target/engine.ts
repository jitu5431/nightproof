import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { setTimeout } from 'node:timers/promises';
import { z } from 'zod';
import type { Experiment } from '../domain/models.js';
import {
  assertRunId,
  atomicWrite,
  hash,
  readJson,
  readText,
  writeJson,
} from '../evidence/files.js';
import { commandResultSchema, commandSucceeded, type CommandResult } from '../execution/process.js';
import type { SandboxPolicy } from '../execution/sandbox.js';
import {
  exhaustedOutput,
  usageNumbers,
  type GenerationResult,
  type PromptGenerator,
} from '../integrations/tirion.js';
import type { StateStore } from '../persistence/store.js';
import {
  classify,
  combine,
  countOutcomes,
  defect,
  driverHash,
  executeTargetCase,
  matches,
  relevantFailure,
  SANDBOX_DEFECT,
  targetJson,
  testOutcomes,
} from './cases.js';
import { byCodeUnit, type PinnedTarget } from './checkout.js';
import { moduleName, suiteSelection, testConfigurationHash } from './config.js';
import {
  appliedSchema,
  baselineSchema,
  candidateFileSchema,
  contextSchema,
  enumerationSchema,
  EVIDENCE_LABEL,
  generatedTestsSchema,
  resultSchema,
  TARGET_VERSION,
  targetManifestSchema,
  targetSummarySchema,
  verdictSchema,
  type Baseline,
  type Detection,
  type Mutant,
  type MutantResult,
  type Resolution,
  type TargetCaseEvidence,
  type TargetEnvironment,
  type TargetManifest,
  type TargetRequest,
  type TargetSummary,
  type TestOutcome,
  type Verdict,
} from './contracts.js';
import { targetPrompt } from './prompt.js';
import {
  nextAttemptAt,
  quotaLogSchema,
  quotaRefusal,
  type QuotaLog,
  type QuotaRefusal,
} from './quota.js';
import { percentile, spreadOverKinds, stratifiedSample } from './stats.js';

export interface TargetEngineOptions {
  runId: string;
  directory: string;
  target: PinnedTarget;
  environment: TargetEnvironment;
  store: StateStore;
  sandbox: SandboxPolicy | null;
  generator: PromptGenerator;
  testMode: boolean;
  /** Required for a new run; an existing run keeps its recorded request. */
  request?: TargetRequest | undefined;
  /** Test hook, called once an experiment is durably marked as running. */
  onStarted?: ((experimentId: string) => void | Promise<void>) | undefined;
}

const startedSchema = z.object({ startedAt: z.iso.datetime() });

export function mutantId(
  commit: string,
  file: string,
  mutation: Pick<Mutant, 'kind' | 'line' | 'column' | 'original' | 'replacement'>,
  testConfiguration: string,
): string {
  const { kind, line, column, original, replacement } = mutation;
  const identity = [commit, file, line, column, kind, original, replacement, testConfiguration];
  return `m-${hash(JSON.stringify(identity)).slice(0, 24)}`;
}

function patchFor(file: string, source: string): string {
  const lines = source.trimEnd().split('\n');
  return `--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${String(lines.length)} @@\n${lines.map((line) => `+${line}`).join('\n')}\n`;
}

function increment(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

const HOUR = 3600000;
type BenchmarkRequest = Extract<TargetRequest, { mode: 'benchmark' }>;
type Outcome = MutantResult['outcome'];
interface Measured {
  mutant: Mutant;
  before: Outcome;
}
interface AcceptedTest {
  file: string;
  source: string;
  hash: string;
  names: string[];
}
const deferredSchema = z.object({
  attempt: z.int(),
  reason: z.enum(['deferred-quota', 'call-cap']),
  retryAt: z.iso.datetime().nullable(),
});

function callOutcome(
  receipt: CommandResult | null,
): 'generated' | 'no-answer' | 'refused-quota' | 'failed' | 'unknown' {
  if (receipt === null) return 'unknown';
  if (commandSucceeded(receipt)) return 'generated';
  if (exhaustedOutput(receipt)) return 'no-answer';
  return quotaRefusal(receipt) ? 'refused-quota' : 'failed';
}
function tokenUsage(receipt: CommandResult | null): Record<string, number> | 'UNKNOWN' {
  try {
    const tokens = Object.entries(usageNumbers(JSON.parse(receipt?.stdout ?? ''))).filter(([key]) =>
      /^usage\.turn\..*tokens$/.test(key),
    );
    return tokens.length > 0 ? Object.fromEntries(tokens) : 'UNKNOWN';
  } catch {
    return 'UNKNOWN';
  }
}

/** The accepted generated test stored for one mutant, after checking its recorded hash. */
function acceptedTests(directory: string, id: string): AcceptedTest[] {
  for (const attempt of [1, 2]) {
    const path = join(directory, `attempt-${String(attempt)}`);
    if (!existsSync(join(path, 'verdict.json'))) continue;
    const verdict = readJson(join(path, 'verdict.json'), verdictSchema);
    if (!verdict.accepted) continue;
    const { source, tests } = readJson(join(path, 'candidate.json'), candidateFileSchema);
    if (tests === null || hash(source) !== verdict.testHash)
      throw new Error(`Accepted test integrity violation for ${id}`);
    return [{ file: verdict.testFile, source, hash: verdict.testHash, names: tests.testNames }];
  }
  return [];
}

export function detection(results: readonly Pick<MutantResult, 'outcome' | 'reason'>[]): Detection {
  const count = (outcome: Outcome): number =>
    results.filter((item) => item.outcome === outcome).length;
  const killed = count('killed');
  const survived = count('survived');
  return {
    killed,
    survived,
    uncertain: count('uncertain'),
    invalid: count('invalid'),
    timeouts: results.filter(
      (item) => item.outcome === 'invalid' && /timeout|timed out/.test(item.reason),
    ).length,
    detection: killed + survived === 0 ? null : killed / (killed + survived),
  };
}

/** Domain services invoked only by the Omega workflow's planner, runner, writer and verifier. */
export class TargetExperiments {
  private clean: Promise<Record<string, string>> | undefined;

  constructor(readonly options: TargetEngineOptions) {}

  private path(...parts: string[]): string {
    return join(this.options.directory, ...parts);
  }
  private mutantPath(mutant: Mutant, ...parts: string[]): string {
    return this.path('experiments', mutant.id, ...parts);
  }
  private attemptPath(mutant: Mutant, attempt: number, ...parts: string[]): string {
    return this.mutantPath(mutant, `attempt-${String(attempt)}`, ...parts);
  }
  private experimentId(mutant: Mutant): string {
    return `${this.options.runId}:${mutant.id}`;
  }

  manifest(): TargetManifest {
    const { runId, target, environment } = this.options;
    const manifest = readJson(this.path('manifest.json'), targetManifestSchema);
    if (
      manifest.runId !== runId ||
      manifest.commit !== target.config.commit ||
      manifest.configHash !== hash(JSON.stringify(target.config)) ||
      manifest.driverHash !== driverHash() ||
      JSON.stringify(manifest.environment) !== JSON.stringify(environment)
    )
      throw new Error('Target or execution identity changed; refusing stale evidence');
    return manifest;
  }

  /** The pinned text of every module, test file, excluded module and the licence. */
  private sources(): Promise<Record<string, string>> {
    this.clean ??= (async () => {
      const { config } = this.options.target;
      mkdirSync(this.path('work'), { recursive: true, mode: 0o700 });
      const copy = mkdtempSync(this.path('work', 'clean-'));
      try {
        const tree = await this.options.target.export(copy);
        const excluded = Object.keys(tree).filter((file) => this.isExcluded(file));
        const files = [...config.modules, ...config.tests, config.licence.file, ...excluded];
        return Object.fromEntries(files.map((file) => [file, readText(join(copy, file))]));
      } finally {
        rmSync(copy, { recursive: true, force: true });
      }
    })();
    return this.clean;
  }
  private isExcluded(file: string): boolean {
    return (
      file.endsWith('.py') &&
      this.options.target.config.excludedModules.some(
        ({ path }) => file === path || file.startsWith(`${path}/`),
      )
    );
  }
  private async source(file: string): Promise<string> {
    const text = (await this.sources())[file];
    if (text === undefined) throw new Error(`Not an included target file: ${file}`);
    return text;
  }

  async plan(): Promise<{ mutants: number; candidates: number; baselineTests: number }> {
    if (!existsSync(this.path('manifest.json')))
      writeJson(this.path('manifest.json'), await this.createManifest());
    const manifest = this.manifest();
    const baseline = await this.baseline();
    return {
      mutants: manifest.mutants.length,
      candidates: manifest.candidates.total,
      baselineTests: Object.keys(baseline.outcomes).length,
    };
  }

  private async createManifest(): Promise<TargetManifest> {
    const { runId, target, environment, request } = this.options;
    const { config } = target;
    if (!request) throw new Error('A new run needs a request');
    mkdirSync(this.path('work'), { recursive: true, mode: 0o700 });
    const copy = mkdtempSync(this.path('work', 'clean-'));
    let cleanTree: Record<string, string>;
    try {
      cleanTree = await target.export(copy);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
    atomicWrite(this.path(`LICENSE.${config.id}`), await this.source(config.licence.file));
    const testHash = testConfigurationHash(config);
    const all: Mutant[] = [];
    const rejected: TargetManifest['candidates']['rejected'] = [];
    const sources = Object.entries(await this.sources());
    const excluded = sources.filter(([file]) => this.isExcluded(file)).map(([, text]) => text);
    // The configuration's order is not used, so enumeration order depends on paths alone.
    for (const file of [...config.modules].sort(byCodeUnit)) {
      const included = sources
        .filter(([other]) => other !== file && other.endsWith('.py') && !this.isExcluded(other))
        .map(([, text]) => text);
      const found = await targetJson(
        'enumerate',
        { source: await this.source(file), included, excluded },
        enumerationSchema,
      );
      rejected.push(...found.rejected.map((item) => ({ ...item, file })));
      for (const item of found.candidates)
        all.push({ ...item, file, rule: null, id: mutantId(config.commit, file, item, testHash) });
    }
    const byModule: Record<string, number> = {};
    const byKind: Record<string, number> = {};
    for (const item of all) {
      increment(byModule, item.file);
      increment(byKind, item.kind);
    }
    const byReason: Record<string, number> = {};
    for (const item of rejected) increment(byReason, item.reason);
    return {
      version: TARGET_VERSION,
      evidence: EVIDENCE_LABEL,
      runId,
      createdAt: new Date().toISOString(),
      target: config.id,
      repository: config.repository,
      commit: config.commit,
      licence: config.licence,
      request,
      policy: {
        concurrency: config.concurrency,
        concurrencyReason: config.concurrencyReason,
        model: config.model,
        maxModelCalls: config.maxModelCalls,
        quota: config.quota,
      },
      configHash: hash(JSON.stringify(config)),
      testConfigurationHash: testHash,
      driverHash: driverHash(),
      environment,
      cleanTree,
      candidates: {
        total: all.length,
        byModule,
        byKind,
        raw: all.length + rejected.length,
        byReason,
        rejected,
      },
      mutants:
        request.mode === 'benchmark'
          ? stratifiedSample(this.unused(all, request), request.count, request.seed)
          : this.investigated(all),
    };
  }

  private otherRun(runId: string): { directory: string; manifest: TargetManifest } {
    assertRunId(runId);
    const directory = join(dirname(this.options.directory), runId);
    const manifest = readJson(join(directory, 'manifest.json'), targetManifestSchema);
    const { config } = this.options.target;
    if (manifest.target !== config.id || manifest.commit !== config.commit)
      throw new Error(`Run ${runId} used another target`);
    return { directory, manifest };
  }

  /** Candidates that no earlier named run has already executed. */
  private unused(all: readonly Mutant[], request: BenchmarkRequest): Mutant[] {
    const runs = [...(request.excludeRuns ?? []), ...(request.withRuns ?? [])];
    const used = new Set(
      runs.flatMap((run) => this.otherRun(run).manifest.mutants.map((mutant) => mutant.id)),
    );
    return all.filter((mutant) => !used.has(mutant.id));
  }

  /** Each configured investigation must match exactly one mutation at the pinned commit. */
  private investigated(all: readonly Mutant[]): Mutant[] {
    return this.options.target.config.investigations.map(({ name, select, rule }) => {
      const found = all.filter(
        (item) =>
          item.file === select.file &&
          item.function === select.function &&
          item.kind === select.kind &&
          item.sourceLine === select.sourceLine &&
          item.original === select.original &&
          item.replacement === select.replacement,
      );
      const [mutant] = found;
      if (!mutant || found.length !== 1)
        throw new Error(`Investigation ${name} matches ${String(found.length)} pinned mutations`);
      return { ...mutant, rule };
    });
  }

  private case(
    name: string,
    evidencePath: string,
    changes: Record<string, string>,
    selection: string[],
    onReport?: (outcomes: Record<string, TestOutcome>) => void,
  ): Promise<TargetCaseEvidence> {
    const manifest = this.manifest();
    return executeTargetCase({
      target: this.options.target,
      sandbox: this.options.sandbox,
      workDirectory: this.path('work'),
      evidencePath,
      name,
      cleanTree: manifest.cleanTree,
      environmentHash: hash(JSON.stringify(manifest.environment)),
      changes,
      selection,
      onReport: (report) => onReport?.(testOutcomes(report)),
    });
  }

  /** Two identical clean runs must agree, pass, and leave the copy untouched. */
  async baseline(): Promise<Baseline> {
    const path = this.path('baseline.json');
    if (existsSync(path)) return readJson(path, baselineSchema);
    const { config } = this.options.target;
    const runs: { evidence: TargetCaseEvidence; outcomes: Record<string, TestOutcome> }[] = [];
    for (const attempt of [1, 2]) {
      const evidencePath = this.path('baseline', `clean-${String(attempt)}.json`);
      const outcomesPath = this.path('baseline', `clean-${String(attempt)}.outcomes.json`);
      const evidence = await this.case(
        `clean-${String(attempt)}`,
        evidencePath,
        {},
        suiteSelection(config),
        (outcomes) => {
          writeJson(outcomesPath, outcomes);
        },
      );
      const problem = defect(evidence);
      if (problem !== null) throw new Error(`Baseline run ${String(attempt)}: ${problem}`);
      runs.push({
        evidence,
        outcomes: readJson(outcomesPath, baselineSchema.shape.outcomes),
      });
    }
    const [first, second] = runs;
    if (!first?.evidence.report || !second) throw new Error('Baseline did not run');
    const { outcomes } = first;
    const unstable = Object.keys({ ...outcomes, ...second.outcomes }).filter(
      (id) => outcomes[id] !== second.outcomes[id] || outcomes[id] === 'failed',
    );
    if (unstable.length > 0)
      throw new Error(`Baseline tests failed or changed outcome: ${unstable.join(', ')}`);
    const counts = countOutcomes(outcomes);
    if (counts.passed === 0) throw new Error('Baseline collected no passing tests');
    const baseline: Baseline = {
      commit: config.commit,
      command: first.evidence.command.command,
      startedAt: first.evidence.command.startedAt,
      durationsMs: runs.map((run) => run.evidence.command.durationMs),
      counts,
      outcomes,
      imports: first.evidence.report.imports,
      cleanCopyUnchanged: true,
    };
    writeJson(path, baseline);
    return baseline;
  }

  private record(
    mutant: Mutant,
    change: Partial<Pick<Experiment, 'status' | 'attempts' | 'result'>>,
    mutationStatus: Experiment['mutation']['status'],
    kind: string,
    suffix: string,
    evidence: Record<string, string | number | boolean | null>,
    id = this.experimentId(mutant),
  ): void {
    const { store, runId } = this.options;
    const now = new Date().toISOString();
    const saved = store.getExperiment(id);
    store.recordExperiment(
      {
        id,
        runId,
        status: 'running',
        attempts: 0,
        result: null,
        createdAt: now,
        ...saved,
        ...change,
        updatedAt: now,
        mutation: {
          id: mutant.id,
          file: mutant.file,
          line: mutant.line,
          operator: mutant.kind,
          original: mutant.original,
          replacement: mutant.replacement,
          fingerprint: mutant.mutatedHash,
          status: mutationStatus,
        },
      },
      { id: `${id}:${suffix}`, runId, kind, timestamp: now, role: null, evidence },
    );
  }

  /** Add an event about a survivor unless an earlier invocation already did. */
  private note(
    mutant: Mutant,
    kind: string,
    suffix: string,
    evidence: Record<string, string | number | boolean | null>,
    status: Experiment['mutation']['status'] = 'survived',
  ): void {
    const id = `${this.experimentId(mutant)}:${suffix}`;
    if (this.options.store.listEvents(this.options.runId).some((item) => item.id === id)) return;
    this.record(mutant, {}, status, kind, suffix, evidence);
  }

  /** Run every planned mutant against the existing suite, exactly once in the ledger. */
  async execute(): Promise<{ completed: number; survivors: number }> {
    const { mutants } = this.manifest();
    let survivors = 0;
    for (const mutant of mutants)
      if ((await this.experiment(mutant)).outcome === 'survived') survivors++;
    return { completed: mutants.length, survivors };
  }

  private experiment(mutant: Mutant): Promise<MutantResult> {
    return this.ledgered(
      mutant,
      this.experimentId(mutant),
      this.mutantPath(mutant, 'result.json'),
      'experiment',
      async () => {
        const { outcomes } = await this.baseline();
        return this.measure(mutant, outcomes, {}, (attempt) =>
          this.mutantPath(mutant, `existing-${String(attempt)}.json`),
        );
      },
    );
  }

  /** Execute once per ledger ID; a finished one is read back, an interrupted one is retried. */
  private async ledgered(
    mutant: Mutant,
    id: string,
    path: string,
    label: 'experiment' | 'remeasure',
    measure: () => Promise<{ result: MutantResult; last: TargetCaseEvidence }>,
  ): Promise<MutantResult> {
    const { store } = this.options;
    const saved = store.getExperiment(id);
    if (saved?.status === 'completed') return readJson(path, resultSchema);
    const attempts = (saved?.attempts ?? 0) + 1;
    this.record(
      mutant,
      { status: 'running', attempts },
      'pending',
      `${label}.started`,
      `started:${String(attempts)}`,
      { retriedAfterInterruption: attempts > 1 },
      id,
    );
    await this.options.onStarted?.(id);
    const { result, last } = await measure();
    writeJson(path, result);
    const testStatus = {
      killed: 'failed',
      survived: 'passed',
      uncertain: 'error',
      invalid: 'error',
    };
    this.record(
      mutant,
      {
        status: 'completed',
        result: {
          id: `${id}:result`,
          status: testStatus[result.outcome] as 'failed' | 'passed' | 'error',
          command: last.command.command,
          exitCode: last.command.exitCode,
          durationMs: result.durationMs,
          evidencePath: path,
          startedAt: last.command.startedAt,
        },
      },
      result.outcome,
      `${label}.completed`,
      'completed',
      { outcome: result.outcome, durationMs: result.durationMs },
      id,
    );
    return result;
  }

  private async mutated(mutant: Mutant): Promise<{ [file: string]: string }> {
    const { kind, line, column, sourceLine, original, replacement } = mutant;
    const applied = await targetJson(
      'apply',
      {
        source: await this.source(mutant.file),
        file: mutant.file,
        mutation: {
          kind,
          function: mutant.function,
          line,
          column,
          sourceLine,
          original,
          replacement,
        },
      },
      appliedSchema,
    );
    if (hash(applied.mutated) !== mutant.mutatedHash) throw new Error('Mutation hash mismatch');
    atomicWrite(this.mutantPath(mutant, 'mutant.diff'), applied.diff);
    return { [mutant.file]: applied.mutated };
  }

  /** Run the suite, plus any added test files, against a mutant; a kill must repeat. */
  private async measure(
    mutant: Mutant,
    outcomes: Baseline['outcomes'],
    added: Record<string, string>,
    evidencePath: (attempt: number) => string,
  ): Promise<{ result: MutantResult; last: TargetCaseEvidence }> {
    const changes = { ...(await this.mutated(mutant)), ...added };
    const selection = [...suiteSelection(this.options.target.config), ...Object.keys(added)];
    const run = (attempt: number): Promise<TargetCaseEvidence> => {
      const path = evidencePath(attempt);
      return this.case(basename(path, '.json'), path, changes, selection);
    };
    let last = await run(1);
    let verdict = classify(last, outcomes);
    let durationMs = last.elapsedMs;
    let executions = 1;
    if (verdict.outcome === 'killed') {
      last = await run(2);
      verdict = combine(verdict, classify(last, outcomes));
      durationMs += last.elapsedMs;
      executions = 2;
    }
    return { result: { mutantId: mutant.id, ...verdict, executions, durationMs }, last };
  }

  private results(): { mutant: Mutant; result: MutantResult }[] {
    return this.manifest().mutants.map((mutant) => ({
      mutant,
      result: readJson(this.mutantPath(mutant, 'result.json'), resultSchema),
    }));
  }
  private verdict(mutant: Mutant, attempt: number): Verdict | null {
    const path = this.attemptPath(mutant, attempt, 'verdict.json');
    return existsSync(path) ? readJson(path, verdictSchema) : null;
  }
  /** Survivors to give to Tirion: those with a rule, or the requested number per operator. */
  private selected(): Mutant[] {
    const survivors = this.results()
      .filter(({ result }) => result.outcome === 'survived')
      .map(({ mutant }) => mutant);
    const { request } = this.manifest();
    return request.mode === 'investigate'
      ? survivors.filter((mutant) => mutant.rule !== null)
      : spreadOverKinds(survivors, request.generate ?? 0, request.seed);
  }
  /** Selected survivors whose previous attempt, if any, was verified and rejected. */
  private open(attempt: number): Mutant[] {
    return this.selected().filter(
      (mutant) => attempt === 1 || this.verdict(mutant, attempt - 1)?.accepted === false,
    );
  }
  private rule(mutant: Mutant): string {
    if (mutant.rule !== null) return mutant.rule;
    return `The current, documented behaviour is correct, but the existing tests also pass after this change, which breaks it. The new test must fail after it.\n${readText(this.mutantPath(mutant, 'mutant.diff'))}`;
  }

  private resolution(mutant: Mutant): Resolution {
    const verdicts = [1, 2].flatMap((attempt) => this.verdict(mutant, attempt) ?? []);
    if (verdicts.some((verdict) => verdict.accepted)) return 'accepted';
    if (verdicts.length >= this.options.target.config.maxAttempts) return 'possibly-equivalent';
    const path = this.mutantPath(mutant, 'deferred.json');
    if (existsSync(path)) return readJson(path, deferredSchema).reason;
    return verdicts.length > 0 ? 'rejected' : 'not-attempted';
  }

  private quotaLog(): QuotaLog {
    const path = this.path('quota.json');
    return existsSync(path) ? readJson(path, quotaLogSchema) : { refusals: [], waiting: [] };
  }
  /** When the next call is allowed, or null if it is allowed now. */
  private blockedUntil(): string | null {
    const now = Date.now();
    const retryAt = this.quotaLog().refusals.at(-1)?.retryAt;
    if (retryAt !== undefined && Date.parse(retryAt) > now) return retryAt;
    const { maxCallsPerHour } = this.options.target.config.quota;
    const since = new Date(now - HOUR).toISOString();
    const recent = this.options.store.listEventsSince('model.call', since);
    const oldest = recent.at(-maxCallsPerHour);
    return oldest ? new Date(Date.parse(oldest.timestamp) + HOUR).toISOString() : null;
  }
  private defer(
    mutant: Mutant,
    attempt: number,
    reason: 'deferred-quota' | 'call-cap',
    retryAt: string | null,
  ): void {
    writeJson(this.mutantPath(mutant, 'deferred.json'), { attempt, reason, retryAt });
    this.note(mutant, `survivor.${reason}`, `${reason}:${String(attempt)}:${retryAt ?? 'none'}`, {
      attempt,
      retryAt,
    });
  }
  /** Keep a refused call on record and out of the way of the retry. */
  private refuse(mutant: Mutant, attempt: number, refusal: QuotaRefusal): void {
    const log = this.quotaLog();
    const number = log.refusals.length + 1;
    const now = Date.now();
    const { quota } = this.options.target.config;
    const retryAt = nextAttemptAt(quota, number, refusal.resetsAt, now);
    const at = new Date(now).toISOString();
    log.refusals.push({ mutantId: mutant.id, attempt, at, ...refusal, retryAt });
    writeJson(this.path('quota.json'), log);
    for (const name of ['command', 'started'])
      renameSync(
        this.attemptPath(mutant, attempt, `generation.${name}.json`),
        this.attemptPath(mutant, attempt, `generation.refused-${String(number)}.${name}.json`),
      );
    this.defer(mutant, attempt, 'deferred-quota', retryAt);
  }

  modelCalls(): TargetSummary['modelCalls'] {
    return this.manifest().mutants.flatMap((mutant) =>
      [1, 2].flatMap((attempt) =>
        // A refused call that was retried stays on record and still counts against the budget.
        [
          ['generation.preflight-started.json', 'generation.preflight-failure.json'],
          ...this.refusedCalls(mutant, attempt),
          ['generation.started.json', 'generation.command.json'],
        ].flatMap(([marker = '', command = '']) => {
          const started = this.attemptPath(mutant, attempt, marker);
          if (!existsSync(started)) return [];
          const path = this.attemptPath(mutant, attempt, command);
          const receipt = existsSync(path) ? readJson(path, commandResultSchema) : null;
          return [
            {
              mutantId: mutant.id,
              attempt,
              startedAt: receipt?.startedAt ?? readJson(started, startedSchema).startedAt,
              durationMs: receipt?.durationMs ?? 0,
              exitCode: receipt?.exitCode ?? null,
              outcome: callOutcome(receipt),
              tokens: tokenUsage(receipt),
            },
          ];
        }),
      ),
    );
  }
  private refusedCalls(mutant: Mutant, attempt: number): string[][] {
    const directory = this.attemptPath(mutant, attempt);
    if (!existsSync(directory)) return [];
    return readdirSync(directory)
      .filter((name) => /^generation\.refused-\d+\.started\.json$/.test(name))
      .sort(byCodeUnit)
      .map((name) => [name, name.replace('.started.', '.command.')]);
  }

  /** Ask Tirion once per open survivor, unless a cap or a quota refusal forbids it for now. */
  async write(attempt: number): Promise<{ generated: number; deferred: number }> {
    const { config } = this.options.target;
    let generated = 0;
    let deferred = 0;
    for (const mutant of this.open(attempt)) {
      if (existsSync(this.attemptPath(mutant, attempt, 'candidate.json'))) continue;
      const started = existsSync(this.attemptPath(mutant, attempt, 'generation.started.json'));
      const until = started ? null : this.blockedUntil();
      if (!started && this.modelCalls().length >= config.maxModelCalls) {
        this.defer(mutant, attempt, 'call-cap', null);
        deferred++;
      } else if (until !== null) {
        this.defer(mutant, attempt, 'deferred-quota', until);
        deferred++;
      } else if (await this.generate(mutant, attempt)) generated++;
      else deferred++;
    }
    return { generated, deferred };
  }

  private noteCall(mutant: Mutant, attempt: number, receipt: CommandResult): void {
    const { startedAt, durationMs, exitCode } = receipt;
    this.note(mutant, 'model.call', `call:${String(attempt)}:${startedAt}`, {
      attempt,
      startedAt,
      durationMs,
      exitCode,
      outcome: callOutcome(receipt),
    });
  }

  /** False when the provider refused the call for quota; any other failure stops the run. */
  private async generate(mutant: Mutant, attempt: number): Promise<boolean> {
    const { config } = this.options.target;
    const path = this.attemptPath(mutant, attempt, 'candidate.json');
    const receiptPath = this.attemptPath(mutant, attempt, 'generation.command.json');
    const module = moduleName(config, mutant.file);
    const source = await this.source(mutant.file);
    const mentions = `${config.package}.${basename(mutant.file, '.py')}`;
    const tests = Object.entries(await this.sources())
      .filter(([file, text]) => config.tests.includes(file) && text.includes(mentions))
      .map(([, text]) => text);
    const context = await targetJson(
      'context',
      { source, function: mutant.function, tests },
      contextSchema,
    );
    const prompt = targetPrompt({
      ...context,
      module,
      function: mutant.function,
      rule: this.rule(mutant),
      feedback: attempt === 1 ? null : (this.verdict(mutant, attempt - 1)?.reason ?? null),
    });
    let reply: GenerationResult;
    try {
      const directory = this.attemptPath(mutant, attempt);
      reply = await this.options.generator({ directory, prompt, maxOutputTokens: 1500 });
    } catch (error) {
      if (!existsSync(receiptPath)) throw error;
      const receipt = readJson(receiptPath, commandResultSchema);
      if (exhaustedOutput(receipt)) {
        this.noteCall(mutant, attempt, receipt);
        const usage = usageNumbers(JSON.parse(receipt.stdout));
        // An empty candidate, which the verifier rejects like any other unusable reply.
        const empty = { source: '', sourceHash: hash(''), origin: 'tirion', usage, tests: null };
        writeJson(path, empty);
        return true;
      }
      const refusal = quotaRefusal(receipt);
      if (refusal === null) throw error;
      this.noteCall(mutant, attempt, receipt);
      this.refuse(mutant, attempt, refusal);
      return false;
    }
    this.noteCall(mutant, attempt, readJson(receiptPath, commandResultSchema));
    if (!this.options.testMode && reply.origin !== 'tirion')
      throw new Error('Live runs require actual Tirion generation');
    const parsed = await targetJson(
      'validate',
      { testSource: reply.source, module, source },
      generatedTestsSchema,
    ).catch(() => null);
    atomicWrite(this.attemptPath(mutant, attempt, 'candidate.py'), reply.source);
    writeJson(path, { ...reply, sourceHash: hash(reply.source), tests: parsed });
    return true;
  }

  /** Retry deferred survivors, waiting at most once per round and never beyond the policy. */
  async retryDeferred(): Promise<{ rounds: number; stillDeferred: number }> {
    const { quota, maxAttempts } = this.options.target.config;
    const pending = (): number =>
      this.selected().filter((mutant) => this.resolution(mutant) === 'deferred-quota').length;
    let rounds = 0;
    while (rounds < quota.maxRetries && pending() > 0) {
      const until = this.blockedUntil();
      const ms = until === null ? 0 : Date.parse(until) - Date.now();
      if (ms > quota.maxWaitMs) break;
      if (ms > 0) {
        const from = new Date().toISOString();
        await setTimeout(ms);
        const log = this.quotaLog();
        log.waiting.push({ from, to: new Date().toISOString(), ms });
        writeJson(this.path('quota.json'), log);
      }
      rounds++;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        await this.write(attempt);
        await this.verify(attempt);
      }
    }
    return { rounds, stillDeferred: pending() };
  }

  async verify(attempt: number): Promise<{ accepted: number }> {
    let accepted = 0;
    for (const mutant of this.open(attempt)) {
      if (!existsSync(this.attemptPath(mutant, attempt, 'candidate.json'))) continue;
      const path = this.attemptPath(mutant, attempt, 'verdict.json');
      const verdict = this.verdict(mutant, attempt) ?? (await this.judge(mutant, attempt));
      writeJson(path, verdict);
      if (verdict.accepted) accepted++;
      const { accepted: isAccepted, reason, patchHash } = verdict;
      this.note(
        mutant,
        'candidate.verified',
        `verdict:${String(attempt)}`,
        { attempt, accepted: isAccepted, reason, patchHash },
        this.resolution(mutant) === 'possibly-equivalent' ? 'equivalent-review' : 'survived',
      );
    }
    return { accepted };
  }

  /** Decide only from pytest executions; no model is involved. */
  private async judge(mutant: Mutant, attempt: number): Promise<Verdict> {
    const { config } = this.options.target;
    const candidate = readJson(
      this.attemptPath(mutant, attempt, 'candidate.json'),
      candidateFileSchema,
    );
    if (hash(candidate.source) !== candidate.sourceHash)
      throw new Error('Generated test integrity violation');
    const testFile = `tests/test_nightproof_${mutant.id.slice(2, 14)}.py`;
    const started = performance.now();
    const reason = await this.rejection(mutant, attempt, testFile, candidate);
    const patch = patchFor(testFile, candidate.source);
    if (reason === null) {
      const patchPath = this.path('patches', `${mutant.id}.patch`);
      if (existsSync(patchPath) && readText(patchPath) !== patch)
        throw new Error('Conflicting existing patch');
      atomicWrite(patchPath, patch);
    }
    return {
      accepted: reason === null,
      reason: reason ?? 'passed on the original and failed relevantly on the mutant',
      decidedAt: new Date().toISOString(),
      verificationMs: performance.now() - started,
      testFile,
      testHash: candidate.sourceHash,
      patchHash: reason === null ? hash(patch) : null,
      licence: `Written against ${config.id} (${config.licence.name}); see LICENSE.${config.id}`,
    };
  }

  private async rejection(
    mutant: Mutant,
    attempt: number,
    testFile: string,
    { source, tests }: z.infer<typeof candidateFileSchema>,
  ): Promise<string | null> {
    if (source === '') return 'no test was returned within the output token limit';
    if (tests === null) return 'the code is outside the allowed test grammar';
    const added = { [testFile]: source };
    const run = async (
      name: string,
      changes: Record<string, string>,
      selection: string[],
    ): Promise<TargetCaseEvidence> => {
      const path = this.attemptPath(mutant, attempt, 'cases', `${name}.json`);
      const evidence = await this.case(name, path, changes, selection);
      // Says nothing about the generated test, so it must not become a rejection.
      if (defect(evidence) === SANDBOX_DEFECT) throw new Error(SANDBOX_DEFECT);
      return evidence;
    };
    const expected: Record<string, TestOutcome> = Object.fromEntries(
      tests.testNames.map((name) => [`${testFile}::${name}`, 'passed']),
    );
    for (const repeat of [1, 2, 3]) {
      const name = `generated-original-${String(repeat)}`;
      if (!matches(await run(name, added, [testFile]), expected))
        return 'it does not pass three times on the original source';
    }
    const mutated = await this.mutated(mutant);
    for (const repeat of [1, 2]) {
      const name = `generated-mutant-${String(repeat)}`;
      const evidence = await run(name, { ...mutated, ...added }, [testFile]);
      if (!relevantFailure(evidence, testFile, mutant.file, tests))
        return 'it does not fail at one of its assertions when the rule is broken';
    }
    const { outcomes } = await this.baseline();
    const suite = [...suiteSelection(this.options.target.config), testFile];
    if (!matches(await run('complete-original', added, suite), { ...outcomes, ...expected }))
      return 'the complete original suite does not pass with it';
    return null;
  }

  /** Results and accepted tests of this run and of the runs named in the request. */
  private everything(): { measured: Measured[]; own: number; tests: AcceptedTest[] } {
    const { request } = this.manifest();
    const own = this.results();
    const measured = own.map(({ mutant, result }) => ({ mutant, before: result.outcome }));
    const tests = own.flatMap(({ mutant }) => acceptedTests(this.mutantPath(mutant), mutant.id));
    for (const runId of request.mode === 'benchmark' ? (request.withRuns ?? []) : []) {
      const { directory, manifest } = this.otherRun(runId);
      for (const mutant of manifest.mutants) {
        const path = join(directory, 'experiments', mutant.id);
        const { outcome } = readJson(join(path, 'result.json'), resultSchema);
        measured.push({ mutant, before: outcome });
        tests.push(...acceptedTests(path, mutant.id));
      }
    }
    tests.sort((a, b) => byCodeUnit(a.file, b.file));
    return { measured, own: own.length, tests };
  }
  private remeasureId(mutant: Mutant, tests: readonly AcceptedTest[]): string {
    const identity = ['before-after', mutant.id, ...tests.map((item) => item.hash)];
    return `r-${hash(JSON.stringify(identity)).slice(0, 24)}`;
  }
  /** Every survivor of this run, and every mutant of the runs that joined. */
  private subjects(): Measured[] {
    const { measured, own } = this.everything();
    return measured.filter((item, index) => index >= own || item.before === 'survived');
  }

  /** Face earlier survivors with the suite plus every accepted test, as separate experiments. */
  async remeasure(): Promise<{ measured: number; tests: number }> {
    const { tests } = this.everything();
    if (tests.length === 0) return { measured: 0, tests: 0 };
    const { outcomes } = await this.baseline();
    const added = Object.fromEntries(tests.map((item) => [item.file, item.source]));
    const expected: Baseline['outcomes'] = { ...outcomes };
    for (const item of tests)
      for (const name of item.names) expected[`${item.file}::${name}`] = 'passed';
    const stage = hash(JSON.stringify(tests.map((item) => item.hash))).slice(0, 12);
    const original = await this.case(
      'after-original',
      this.path('remeasure', `original-${stage}.json`),
      added,
      [...suiteSelection(this.options.target.config), ...Object.keys(added)],
    );
    if (!matches(original, expected))
      throw new Error('The original source fails with all accepted tests together');
    const subjects = this.subjects();
    for (const { mutant } of subjects) {
      const id = this.remeasureId(mutant, tests);
      const path = this.path('remeasure', id, 'result.json');
      await this.ledgered(mutant, `${this.options.runId}:${id}`, path, 'remeasure', () =>
        this.measure(mutant, expected, added, (attempt) =>
          this.path('remeasure', id, `after-${String(attempt)}.json`),
        ),
      );
    }
    return { measured: subjects.length, tests: tests.length };
  }

  private remeasured(): TargetSummary['remeasure'] {
    const { measured, tests } = this.everything();
    if (tests.length === 0) return null;
    const results = this.subjects().map(({ mutant, before }) => {
      const id = this.remeasureId(mutant, tests);
      return { ...readJson(this.path('remeasure', id, 'result.json'), resultSchema), id, before };
    });
    const after = new Map(results.map((item) => [item.mutantId, item]));
    const review = new Set(
      this.selected()
        .filter((mutant) => this.resolution(mutant) === 'possibly-equivalent')
        .map((mutant) => mutant.id),
    );
    // One that another accepted test kills is proven not to be equivalent, so it counts.
    const counted = measured.filter(
      ({ mutant }) => !review.has(mutant.id) || after.get(mutant.id)?.outcome === 'killed',
    );
    return {
      tests: tests.map(({ file, hash: digest }) => ({ file, hash: digest })),
      durationMs: results.reduce((total, item) => total + item.durationMs, 0),
      results,
      possiblyEquivalentExcluded: measured.length - counted.length,
      before: detection(counted.map((item) => ({ outcome: item.before, reason: '' }))),
      after: detection(
        counted.map((item) => after.get(item.mutant.id) ?? { outcome: item.before, reason: '' }),
      ),
    };
  }

  /** Summarize stored evidence only, after checking it against the ledger. */
  finish(): TargetSummary {
    const { directory, runId, store, target } = this.options;
    const results = this.results();
    const verdicts = results.flatMap(({ mutant }) =>
      [1, 2].flatMap((attempt) => {
        const verdict = this.verdict(mutant, attempt);
        return verdict ? [{ ...verdict, mutantId: mutant.id, attempt }] : [];
      }),
    );
    const modelCalls = this.modelCalls();
    const outcomes: Record<string, number> = {};
    for (const { result } of results) increment(outcomes, result.outcome);
    const durations = results.map(({ result }) => result.durationMs);
    // Time spent on a call that returned no test was still a genuine attempt.
    const answered = modelCalls.filter((call) =>
      ['generated', 'no-answer'].includes(call.outcome ?? ''),
    );
    const called = [...new Set(answered.map((call) => call.mutantId))];
    const cycle = (id: string): number =>
      answered
        .filter((call) => call.mutantId === id)
        .reduce((total, call) => total + call.durationMs, 0) +
      verdicts
        .filter((verdict) => verdict.mutantId === id)
        .reduce((total, verdict) => total + verdict.verificationMs, 0);
    const summary = targetSummarySchema.parse({
      runId,
      evidence: EVIDENCE_LABEL,
      completedAt: new Date().toISOString(),
      concurrency: target.config.concurrency,
      outcomes: { killed: 0, survived: 0, uncertain: 0, invalid: 0, ...outcomes },
      medianMs: percentile(durations, 0.5),
      p90Ms: percentile(durations, 0.9),
      survivalRate: (outcomes['survived'] ?? 0) / results.length,
      results: results.map(({ result }) => result),
      verdicts,
      modelCalls,
      survivorCyclesMs: called.map(cycle),
      survivors: this.selected().map((mutant) => ({
        mutantId: mutant.id,
        kind: mutant.kind,
        file: mutant.file,
        resolution: this.resolution(mutant),
        calls: modelCalls.filter((call) => call.mutantId === mutant.id).length,
        verifiedAttempts: verdicts.filter((verdict) => verdict.mutantId === mutant.id).length,
        cycleMs: called.includes(mutant.id) ? cycle(mutant.id) : null,
      })),
      remeasure: this.remeasured(),
      waitingMs: this.quotaLog().waiting.reduce((total, item) => total + item.ms, 0),
    });
    writeJson(join(directory, 'events.json'), store.listEvents(runId));
    writeJson(join(directory, 'summary.json'), summary);
    return summary;
  }
}
