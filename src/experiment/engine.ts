import { existsSync, lstatSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { atomicWrite, hash, readJson, readText, writeJson } from '../evidence/files.js';
import type { StateStore } from '../persistence/store.js';
import type { TestGenerator } from '../integrations/tirion.js';
import {
  candidateSchema,
  caseSchema,
  EXPERIMENT_VERSION,
  GENERATED_FILE,
  manifestSchema,
  planSchema,
  verificationSchema,
  type Manifest,
  type TestCaseEvidence,
  type Verification,
} from './contracts.js';
import {
  allPassed,
  assertionKilled,
  DRIVER,
  executeCase,
  PROJECT_ROOT,
  pythonIdentity,
  pythonJson,
} from './python.js';

export interface ExperimentOptions {
  runId: string;
  directory: string;
  sourceDirectory: string;
  timeoutMs: number;
  generator: TestGenerator;
  testMode: boolean;
  store: StateStore;
}
const generatedSchema = z.object({
  source: z.string(),
  origin: z.enum(['tirion', 'test-fixture']),
  usage: z.record(z.string(), z.number()),
  sourceHash: z.string(),
  testId: z.string(),
  assertionLine: z.int(),
});

function testOnlyPatch(source: string): string {
  const lines = source.trimEnd().split('\n');
  return `--- /dev/null\n+++ b/${GENERATED_FILE}\n@@ -0,0 +1,${String(lines.length)} @@\n${lines.map((line) => `+${line}`).join('\n')}\n`;
}

export function readVerifiedResult(directory: string, runId: string): Verification {
  const manifest = readJson(join(directory, 'manifest.json'), manifestSchema);
  const result = readJson(join(directory, 'verification.json'), verificationSchema);
  if (
    manifest.runId !== runId ||
    result.runId !== runId ||
    result.experimentId !== manifest.experimentId
  )
    throw new Error('Verification identity mismatch');
  const patch = join(directory, 'test-only.patch');
  if (result.accepted) {
    const generated = readJson(join(directory, 'generated.json'), generatedSchema);
    if (
      result.outcome !== 'verified' ||
      result.generatedHash !== hash(generated.source) ||
      generated.sourceHash !== result.generatedHash ||
      generated.testId !== result.testId ||
      result.patchPath !== patch ||
      readText(join(directory, 'candidate.py')) !== generated.source ||
      readText(patch) !== testOnlyPatch(generated.source)
    ) {
      throw new Error('Verified artifact integrity violation');
    }
  } else if (
    result.outcome !== 'already-detected' ||
    result.patchPath !== null ||
    existsSync(patch)
  ) {
    throw new Error('Unverified patch artifact');
  }
  return result;
}

/** Domain services invoked only by the real Omega planner/writer/verifier nodes. */
export class SampleExperiment {
  constructor(readonly options: ExperimentOptions) {}

  private inputs(): { source: string; tests: string } {
    const sourcePath = join(this.options.sourceDirectory, 'eligibility.py');
    const testsPath = join(this.options.sourceDirectory, 'test_eligibility.py');
    if (!lstatSync(sourcePath).isFile() || !lstatSync(testsPath).isFile())
      throw new Error('Sample inputs must be regular files');
    return { source: readText(sourcePath), tests: readText(testsPath) };
  }

  manifest(): Manifest {
    const manifest = readJson(join(this.options.directory, 'manifest.json'), manifestSchema);
    const input = this.inputs();
    if (
      manifest.runId !== this.options.runId ||
      manifest.sourceDirectory !== resolve(this.options.sourceDirectory) ||
      manifest.sourceHash !== hash(input.source) ||
      manifest.testsHash !== hash(input.tests) ||
      manifest.driverHash !== hash(readText(DRIVER)) ||
      manifest.dependenciesHash !== hash(readText(join(PROJECT_ROOT, 'requirements-dev.txt'))) ||
      manifest.pythonIdentity !== pythonIdentity() ||
      manifest.timeoutMs !== this.options.timeoutMs ||
      hash(manifest.plan.original) !== manifest.sourceHash ||
      hash(manifest.plan.mutated) !== manifest.mutatedHash
    )
      throw new Error('Source or execution identity changed; refusing stale evidence');
    for (const [file, expected] of [
      ['original.py', manifest.sourceHash],
      ['mutated.py', manifest.mutatedHash],
      ['existing-tests.py', manifest.testsHash],
    ]) {
      if (!file || !expected || hash(readText(join(this.options.directory, file))) !== expected)
        throw new Error('Snapshot integrity violation');
    }
    return manifest;
  }

  async plan(): Promise<{ outcome: 'survived' | 'already-detected'; experimentId: string }> {
    const { directory, runId, store } = this.options;
    if (!existsSync(join(directory, 'manifest.json'))) {
      const input = this.inputs();
      const plan = await pythonJson('plan', { source: input.source }, planSchema);
      if (plan.original !== input.source || plan.mutated.length !== plan.original.length - 1)
        throw new Error('Mutation integrity violation');
      const sourceHash = hash(input.source);
      const testsHash = hash(input.tests);
      const manifest: Manifest = {
        version: EXPERIMENT_VERSION,
        runId,
        experimentId: `exp-${hash(`${runId}:${sourceHash}:${testsHash}:gte-to-gt`).slice(0, 24)}`,
        createdAt: new Date().toISOString(),
        sourceDirectory: resolve(this.options.sourceDirectory),
        sourceHash,
        testsHash,
        mutatedHash: hash(plan.mutated),
        driverHash: hash(readText(DRIVER)),
        dependenciesHash: hash(readText(join(PROJECT_ROOT, 'requirements-dev.txt'))),
        pythonIdentity: pythonIdentity(),
        timeoutMs: this.options.timeoutMs,
        plan,
      };
      atomicWrite(join(directory, 'original.py'), input.source);
      atomicWrite(join(directory, 'mutated.py'), plan.mutated);
      atomicWrite(join(directory, 'existing-tests.py'), input.tests);
      atomicWrite(join(directory, 'mutation.diff'), plan.diff);
      writeJson(join(directory, 'manifest.json'), manifest);
    }
    const manifest = this.manifest();
    if (!store.getExperiment(manifest.experimentId))
      store.saveExperiment({
        id: manifest.experimentId,
        runId,
        status: 'running',
        attempts: 1,
        result: null,
        createdAt: manifest.createdAt,
        updatedAt: manifest.createdAt,
        mutation: {
          id: `${manifest.experimentId}-boundary`,
          file: 'eligibility.py',
          line: manifest.plan.line,
          operator: 'greater-than-or-equal-to-greater-than',
          original: '>=',
          replacement: '>',
          fingerprint: hash(manifest.plan.diff),
          status: 'pending',
        },
      });
    const original = await this.case('baseline-original', false, ['test_eligibility.py']);
    if (!allPassed(original)) throw new Error('Baseline original failed; generation is forbidden');
    const mutant = await this.case('baseline-mutant', true, ['test_eligibility.py']);
    let outcome: 'survived' | 'already-detected';
    if (allPassed(mutant, original.report?.nodeIds)) outcome = 'survived';
    else if (
      assertionKilled(mutant) &&
      JSON.stringify(mutant.report?.nodeIds) === JSON.stringify(original.report?.nodeIds)
    )
      outcome = 'already-detected';
    else throw new Error('Mutant baseline had an invalid or unrelated failure');
    const experiment = store.getExperiment(manifest.experimentId);
    if (!experiment) throw new Error('Missing experiment');
    store.saveExperiment({
      ...experiment,
      mutation: { ...experiment.mutation, status: outcome === 'survived' ? 'survived' : 'killed' },
      updatedAt: new Date().toISOString(),
    });
    writeJson(join(directory, 'planning.json'), { outcome, experimentId: manifest.experimentId });
    return { outcome, experimentId: manifest.experimentId };
  }

  private planning(): 'survived' | 'already-detected' {
    this.manifest();
    return readJson(
      join(this.options.directory, 'planning.json'),
      z.object({ outcome: z.enum(['survived', 'already-detected']) }),
    ).outcome;
  }

  async writeTest(): Promise<{ generated: boolean }> {
    if (this.planning() === 'already-detected') return { generated: false };
    const path = join(this.options.directory, 'generated.json');
    if (!existsSync(path)) {
      const manifest = this.manifest();
      const generated = await this.options.generator({
        directory: this.options.directory,
        source: manifest.plan.original,
        tests: readText(join(this.options.directory, 'existing-tests.py')),
      });
      if (!this.options.testMode && generated.origin !== 'tirion')
        throw new Error('Live runs require actual Tirion generation');
      const candidate = await pythonJson(
        'validate',
        { testSource: generated.source },
        candidateSchema,
      );
      writeJson(path, {
        ...generated,
        sourceHash: hash(generated.source),
        testId: candidate.testId,
        assertionLine: candidate.assertionLine,
      });
    }
    const generated = readJson(path, generatedSchema);
    if (hash(generated.source) !== generated.sourceHash)
      throw new Error('Generated test integrity violation');
    if (!this.options.testMode && generated.origin !== 'tirion')
      throw new Error('Fixture output cannot be used as live evidence');
    const candidatePath = join(this.options.directory, 'candidate.py');
    if (existsSync(candidatePath) && readText(candidatePath) !== generated.source)
      throw new Error('Candidate artifact integrity violation');
    if (!existsSync(candidatePath)) atomicWrite(candidatePath, generated.source);
    this.manifest();
    return { generated: true };
  }

  async verify(): Promise<Verification> {
    const { directory, store, runId } = this.options;
    const manifest = this.manifest();
    const original = await this.case('baseline-original', false, ['test_eligibility.py']);
    const mutant = await this.case('baseline-mutant', true, ['test_eligibility.py']);
    if (!allPassed(original)) throw new Error('Verifier rejected original baseline');
    const cases = ['baseline-original', 'baseline-mutant'];
    let generatedHash: string | null = null;
    let testId: string | null = null;
    let patchPath: string | null = null;
    const outcome = this.planning();
    if (outcome === 'already-detected') {
      if (!assertionKilled(mutant)) throw new Error('Verifier rejected claimed existing kill');
    } else {
      if (!allPassed(mutant, original.report?.nodeIds))
        throw new Error('Verifier rejected claimed survivor');
      const generated = readJson(join(directory, 'generated.json'), generatedSchema);
      if (
        hash(generated.source) !== generated.sourceHash ||
        (!this.options.testMode && generated.origin !== 'tirion')
      )
        throw new Error('Verifier rejected generation provenance');
      const candidate = await pythonJson(
        'validate',
        { testSource: generated.source },
        candidateSchema,
      );
      if (
        candidate.testId !== generated.testId ||
        candidate.assertionLine !== generated.assertionLine
      )
        throw new Error('Candidate identity mismatch');
      for (let attempt = 1; attempt <= 3; attempt++) {
        const name = `generated-original-${String(attempt)}`;
        const result = await this.case(name, false, [candidate.testId], generated.source);
        cases.push(name);
        if (!allPassed(result, [candidate.testId])) throw new Error(`Verifier rejected ${name}`);
      }
      const killed = await this.case(
        'generated-mutant',
        true,
        [candidate.testId],
        generated.source,
      );
      cases.push('generated-mutant');
      if (!assertionKilled(killed, candidate))
        throw new Error('Mutant did not fail at the intended boundary assertion');
      const complete = await this.case(
        'complete-original',
        false,
        ['test_eligibility.py', GENERATED_FILE],
        generated.source,
      );
      cases.push('complete-original');
      if (!allPassed(complete, [...(original.report?.nodeIds ?? []), candidate.testId]))
        throw new Error('Complete original suite failed');
      generatedHash = generated.sourceHash;
      testId = candidate.testId;
      const patch = testOnlyPatch(generated.source);
      patchPath = join(directory, 'test-only.patch');
      if (existsSync(patchPath) && readText(patchPath) !== patch)
        throw new Error('Conflicting existing patch');
      atomicWrite(patchPath, patch);
    }
    this.manifest();
    const verification: Verification = {
      runId,
      experimentId: manifest.experimentId,
      verifiedAt: new Date().toISOString(),
      outcome: outcome === 'survived' ? 'verified' : 'already-detected',
      accepted: outcome === 'survived',
      generatedHash,
      testId,
      cases,
      patchPath,
    };
    writeJson(join(directory, 'verification.json'), verification);
    const experiment = store.getExperiment(manifest.experimentId);
    if (!experiment) throw new Error('Missing experiment');
    const last = readJson(
      join(directory, 'cases', `${cases.at(-1) ?? 'baseline-original'}.json`),
      caseSchema,
    );
    store.saveExperiment({
      ...experiment,
      status: 'completed',
      updatedAt: verification.verifiedAt,
      mutation: { ...experiment.mutation, status: 'killed' },
      result: {
        id: `${manifest.experimentId}-result`,
        status: last.command.exitCode === 0 ? 'passed' : 'failed',
        command: last.command.command,
        exitCode: last.command.exitCode,
        durationMs: last.command.durationMs,
        evidencePath: join(directory, 'verification.json'),
        startedAt: last.command.startedAt,
      },
    });
    return verificationSchema.parse(verification);
  }

  async case(
    name: string,
    mutant: boolean,
    selection: string[],
    generated?: string,
  ): Promise<TestCaseEvidence> {
    const manifest = this.manifest();
    const result = await executeCase({
      directory: this.options.directory,
      name,
      source: mutant ? manifest.plan.mutated : manifest.plan.original,
      tests: readText(join(this.options.directory, 'existing-tests.py')),
      selection,
      timeoutMs: this.options.timeoutMs,
      ...(generated === undefined ? {} : { generated }),
    });
    this.manifest();
    return result;
  }
}
