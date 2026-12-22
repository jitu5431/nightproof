import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import type { Experiment } from '../domain/models.js';
import { atomicWrite, hash, readJson, readText, writeJson } from '../evidence/files.js';
import { commandResultSchema } from '../execution/process.js';
import type { PromptGenerator } from '../integrations/tirion.js';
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
  targetJson,
  testOutcomes,
} from './cases.js';
import type { PinnedTarget } from './checkout.js';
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
  type Mutant,
  type MutantResult,
  type TargetCaseEvidence,
  type TargetEnvironment,
  type TargetManifest,
  type TargetRequest,
  type TargetSummary,
  type TestOutcome,
  type Verdict,
} from './contracts.js';
import { targetPrompt } from './prompt.js';
import { percentile, stratifiedSample } from './stats.js';

export interface TargetEngineOptions {
  runId: string;
  directory: string;
  target: PinnedTarget;
  environment: TargetEnvironment;
  store: StateStore;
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

  /** The pinned text of every module, test file and the licence. */
  private sources(): Promise<Record<string, string>> {
    this.clean ??= (async () => {
      const { config } = this.options.target;
      mkdirSync(this.path('work'), { recursive: true, mode: 0o700 });
      const copy = mkdtempSync(this.path('work', 'clean-'));
      try {
        await this.options.target.export(copy);
        const files = [...config.modules, ...config.tests, config.licence.file];
        return Object.fromEntries(files.map((file) => [file, readText(join(copy, file))]));
      } finally {
        rmSync(copy, { recursive: true, force: true });
      }
    })();
    return this.clean;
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
    for (const file of config.modules) {
      const found = await targetJson(
        'enumerate',
        { source: await this.source(file) },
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
      configHash: hash(JSON.stringify(config)),
      testConfigurationHash: testHash,
      driverHash: driverHash(),
      environment,
      cleanTree,
      candidates: { total: all.length, byModule, byKind, rejected },
      mutants:
        request.mode === 'benchmark'
          ? stratifiedSample(all, request.count, request.seed)
          : this.investigated(all),
    };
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
  ): void {
    const { store, runId } = this.options;
    const id = this.experimentId(mutant);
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

  /** Run every planned mutant against the existing suite, exactly once in the ledger. */
  async execute(): Promise<{ completed: number; survivors: number }> {
    const { mutants } = this.manifest();
    let survivors = 0;
    for (const mutant of mutants)
      if ((await this.experiment(mutant)).outcome === 'survived') survivors++;
    return { completed: mutants.length, survivors };
  }

  private async experiment(mutant: Mutant): Promise<MutantResult> {
    const { store } = this.options;
    const id = this.experimentId(mutant);
    const path = this.mutantPath(mutant, 'result.json');
    const saved = store.getExperiment(id);
    if (saved?.status === 'completed') return readJson(path, resultSchema);
    const attempts = (saved?.attempts ?? 0) + 1;
    this.record(
      mutant,
      { status: 'running', attempts },
      'pending',
      'experiment.started',
      `started:${String(attempts)}`,
      { retriedAfterInterruption: attempts > 1 },
    );
    await this.options.onStarted?.(id);
    const { result, last } = await this.measure(mutant);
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
      'experiment.completed',
      'completed',
      { outcome: result.outcome, durationMs: result.durationMs },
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

  private async measure(
    mutant: Mutant,
  ): Promise<{ result: MutantResult; last: TargetCaseEvidence }> {
    const { outcomes } = await this.baseline();
    const changes = await this.mutated(mutant);
    const run = (attempt: number): Promise<TargetCaseEvidence> =>
      this.case(
        `existing-${String(attempt)}`,
        this.mutantPath(mutant, `existing-${String(attempt)}.json`),
        changes,
        suiteSelection(this.options.target.config),
      );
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
  /** Survivors with a documented rule that no earlier attempt resolved. */
  private open(attempt: number): Mutant[] {
    return this.results()
      .filter(({ result }) => result.outcome === 'survived')
      .map(({ mutant }) => mutant)
      .filter(
        (mutant) =>
          mutant.rule !== null && (attempt === 1 || !this.verdict(mutant, attempt - 1)?.accepted),
      );
  }

  modelCalls(): TargetSummary['modelCalls'] {
    return this.manifest().mutants.flatMap((mutant) =>
      [1, 2].flatMap((attempt) =>
        // A refused call that was retried stays on record and still counts against the budget.
        [
          ['generation.preflight-started.json', 'generation.preflight-failure.json'],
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
            },
          ];
        }),
      ),
    );
  }

  async write(attempt: number): Promise<{ generated: number }> {
    const { config } = this.options.target;
    let generated = 0;
    for (const mutant of this.open(attempt)) {
      const path = this.attemptPath(mutant, attempt, 'candidate.json');
      if (existsSync(path)) continue;
      const started = existsSync(this.attemptPath(mutant, attempt, 'generation.started.json'));
      if (!started && this.modelCalls().length >= config.maxModelCalls)
        throw new Error('The model call budget is exhausted');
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
      const reply = await this.options.generator({
        directory: this.attemptPath(mutant, attempt),
        prompt: targetPrompt({
          ...context,
          module,
          function: mutant.function,
          rule: mutant.rule ?? '',
          feedback: attempt === 1 ? null : (this.verdict(mutant, attempt - 1)?.reason ?? null),
        }),
        maxOutputTokens: 1500,
      });
      if (!this.options.testMode && reply.origin !== 'tirion')
        throw new Error('Live runs require actual Tirion generation');
      const parsed = await targetJson(
        'validate',
        { testSource: reply.source, module, source },
        generatedTestsSchema,
      ).catch(() => null);
      atomicWrite(this.attemptPath(mutant, attempt, 'candidate.py'), reply.source);
      writeJson(path, { ...reply, sourceHash: hash(reply.source), tests: parsed });
      generated++;
    }
    return { generated };
  }

  async verify(attempt: number): Promise<{ accepted: number }> {
    let accepted = 0;
    for (const mutant of this.open(attempt)) {
      const path = this.attemptPath(mutant, attempt, 'verdict.json');
      const verdict = this.verdict(mutant, attempt) ?? (await this.judge(mutant, attempt));
      writeJson(path, verdict);
      if (verdict.accepted) accepted++;
      const event = `verdict:${String(attempt)}`;
      const recorded = this.options.store
        .listEvents(this.options.runId)
        .some((item) => item.id === `${this.experimentId(mutant)}:${event}`);
      if (!recorded)
        this.record(mutant, {}, 'survived', 'candidate.verified', event, {
          attempt,
          accepted: verdict.accepted,
          reason: verdict.reason,
          patchHash: verdict.patchHash,
        });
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
    if (tests === null) return 'the code is outside the allowed test grammar';
    const added = { [testFile]: source };
    const run = (
      name: string,
      changes: Record<string, string>,
      selection: string[],
    ): Promise<TargetCaseEvidence> =>
      this.case(
        name,
        this.attemptPath(mutant, attempt, 'cases', `${name}.json`),
        changes,
        selection,
      );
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
    const answered = modelCalls.filter((call) => call.exitCode === 0);
    const called = [...new Set(answered.map((call) => call.mutantId))];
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
      survivorCyclesMs: called.map(
        (id) =>
          answered
            .filter((call) => call.mutantId === id)
            .reduce((total, call) => total + call.durationMs, 0) +
          verdicts
            .filter((verdict) => verdict.mutantId === id)
            .reduce((total, verdict) => total + verdict.verificationMs, 0),
      ),
    });
    writeJson(join(directory, 'events.json'), store.listEvents(runId));
    writeJson(join(directory, 'summary.json'), summary);
    return summary;
  }
}
