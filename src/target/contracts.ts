import { z } from 'zod';
import { commandResultSchema } from '../execution/process.js';
import { pytestReportSchema } from '../experiment/contracts.js';
import { mutationKindSchema } from './config.js';

export const TARGET_VERSION = 'pinned-target-v1/omega-1.9.0';
export const EVIDENCE_LABEL = 'real-third-party-target';

export const environmentSchema = z.object({
  python: z.string(),
  packages: z.array(z.string()),
  platform: z.string(),
});
export type TargetEnvironment = z.infer<typeof environmentSchema>;

export const mutationSchema = z.object({
  kind: mutationKindSchema,
  function: z.string(),
  line: z.int().positive(),
  column: z.int().nonnegative(),
  sourceLine: z.string(),
  original: z.string(),
  replacement: z.string(),
});
export const enumerationSchema = z.object({
  candidates: z.array(mutationSchema.extend({ mutatedHash: z.string() })),
  rejected: z.array(mutationSchema.extend({ reason: z.string() })),
});
export const appliedSchema = z.object({ mutated: z.string(), diff: z.string().min(1) });
export const contextSchema = z.object({ definition: z.string().min(1), tests: z.string() });
export const generatedTestsSchema = z.object({
  testNames: z.array(z.string()).min(1),
  assertions: z.array(z.tuple([z.int(), z.int()])).min(1),
});
export type GeneratedTests = z.infer<typeof generatedTestsSchema>;

export const mutantSchema = mutationSchema.extend({
  id: z.string(),
  file: z.string(),
  mutatedHash: z.string(),
  /** The documented behaviour a missing test must protect; null for benchmark mutants. */
  rule: z.string().nullable(),
});
export type Mutant = z.infer<typeof mutantSchema>;

export const requestSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('investigate') }),
  z.object({
    mode: z.literal('benchmark'),
    count: z.int().min(1).max(60),
    seed: z.int().nonnegative(),
  }),
]);
export type TargetRequest = z.infer<typeof requestSchema>;

export const targetManifestSchema = z.object({
  version: z.literal(TARGET_VERSION),
  evidence: z.literal(EVIDENCE_LABEL),
  runId: z.string(),
  createdAt: z.iso.datetime(),
  target: z.string(),
  repository: z.string(),
  commit: z.string(),
  licence: z.object({ name: z.string(), file: z.string(), sha256: z.string() }),
  request: requestSchema,
  configHash: z.string(),
  testConfigurationHash: z.string(),
  driverHash: z.string(),
  environment: environmentSchema,
  cleanTree: z.record(z.string(), z.string()),
  candidates: z.object({
    total: z.int(),
    byModule: z.record(z.string(), z.int()),
    byKind: z.record(z.string(), z.int()),
    rejected: z.array(mutationSchema.extend({ file: z.string(), reason: z.string() })),
  }),
  mutants: z.array(mutantSchema).min(1),
});
export type TargetManifest = z.infer<typeof targetManifestSchema>;

export const targetReportSchema = pytestReportSchema.extend({
  timeouts: z.array(z.string()),
  /** Per failed test, the last line reached in the test's own file. */
  testLines: z.record(z.string(), z.int()),
  imports: z.record(z.string(), z.string()),
  importsInsideCopy: z.boolean(),
});
export type TargetReport = z.infer<typeof targetReportSchema>;

export const outcomeSchema = z.enum(['passed', 'failed', 'skipped', 'incomplete']);
export type TestOutcome = z.infer<typeof outcomeSchema>;

/** One pytest execution. Passing tests are counted and hashed, not listed, to bound its size. */
export const targetCaseSchema = z.object({
  name: z.string(),
  fingerprint: z.string(),
  selection: z.array(z.string()),
  command: commandResultSchema,
  /** Wall time of copying, testing and hashing. */
  elapsedMs: z.number(),
  sourceIntact: z.boolean(),
  report: z
    .object({
      exitCode: z.int(),
      collected: z.int(),
      counts: z.record(outcomeSchema, z.int()),
      outcomesHash: z.string(),
      collectionErrors: z.array(z.string()),
      timeouts: z.array(z.string()),
      imports: z.record(z.string(), z.string()),
      importsInsideCopy: z.boolean(),
      problems: z.array(
        pytestReportSchema.shape.reports.element.extend({ testLine: z.int().nullable() }),
      ),
    })
    .nullable(),
});
export type TargetCaseEvidence = z.infer<typeof targetCaseSchema>;

export const baselineSchema = z.object({
  commit: z.string(),
  command: z.array(z.string()),
  startedAt: z.iso.datetime(),
  /** Pytest process time of both identical runs. */
  durationsMs: z.array(z.number()),
  counts: z.record(outcomeSchema, z.int()),
  outcomes: z.record(z.string(), outcomeSchema),
  imports: z.record(z.string(), z.string()),
  cleanCopyUnchanged: z.literal(true),
});
export type Baseline = z.infer<typeof baselineSchema>;

export const resultSchema = z.object({
  mutantId: z.string(),
  outcome: z.enum(['killed', 'survived', 'uncertain', 'invalid']),
  reason: z.string(),
  killedBy: z.array(
    z.object({
      testId: z.string(),
      exceptionType: z.string().nullable(),
      message: z.string().nullable(),
    }),
  ),
  executions: z.int().positive(),
  durationMs: z.number(),
});
export type MutantResult = z.infer<typeof resultSchema>;

export const candidateFileSchema = z.object({
  source: z.string(),
  sourceHash: z.string(),
  origin: z.enum(['tirion', 'test-fixture']),
  usage: z.record(z.string(), z.number()),
  /** Null when the restricted test grammar rejected the reply. */
  tests: generatedTestsSchema.nullable(),
});

export const verdictSchema = z.object({
  accepted: z.boolean(),
  reason: z.string(),
  decidedAt: z.iso.datetime(),
  verificationMs: z.number(),
  testFile: z.string(),
  testHash: z.string(),
  patchHash: z.string().nullable(),
  licence: z.string(),
});
export type Verdict = z.infer<typeof verdictSchema>;

export const modelCallSchema = z.object({
  mutantId: z.string(),
  attempt: z.int(),
  startedAt: z.iso.datetime(),
  durationMs: z.number(),
  exitCode: z.int().nullable(),
});

export const targetSummarySchema = z.object({
  runId: z.string(),
  evidence: z.literal(EVIDENCE_LABEL),
  completedAt: z.iso.datetime(),
  concurrency: z.int(),
  outcomes: z.record(resultSchema.shape.outcome, z.int()),
  medianMs: z.number(),
  p90Ms: z.number(),
  survivalRate: z.number(),
  results: z.array(resultSchema),
  verdicts: z.array(verdictSchema.extend({ mutantId: z.string(), attempt: z.int() })),
  modelCalls: z.array(modelCallSchema),
  /** Successful generation plus verification, over all attempts of each mutant given to Tirion. */
  survivorCyclesMs: z.array(z.number()),
});
export type TargetSummary = z.infer<typeof targetSummarySchema>;
