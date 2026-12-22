import { z } from 'zod';
import { commandResultSchema } from '../execution/process.js';
import { pytestReportSchema } from '../experiment/contracts.js';
import { mutationKindSchema } from './config.js';

export const TARGET_VERSION = 'pinned-target-v2/omega-1.9.0';
/** Step 4 evidence stays readable, but its runs cannot be continued. */
const PREVIOUS_VERSION = 'pinned-target-v1/omega-1.9.0';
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
    /** How many survivors to give to Tirion, spread over the operators. */
    generate: z.int().min(0).max(20).optional(),
    /** Runs whose mutants must not be sampled again. */
    excludeRuns: z.array(z.string()).optional(),
    /** Runs whose mutants and accepted tests join the before/after stage. */
    withRuns: z.array(z.string()).optional(),
  }),
  /** A batch of a campaign: exactly these mutants, in this order. */
  z.object({
    mode: z.literal('queue'),
    campaign: z.string(),
    mutants: z
      .array(z.string().regex(/^m-[0-9a-f]{24}$/))
      .min(1)
      .max(100),
  }),
]);
export type TargetRequest = z.infer<typeof requestSchema>;

export const targetManifestSchema = z.object({
  version: z.enum([TARGET_VERSION, PREVIOUS_VERSION]),
  evidence: z.literal(EVIDENCE_LABEL),
  runId: z.string(),
  createdAt: z.iso.datetime(),
  target: z.string(),
  repository: z.string(),
  commit: z.string(),
  licence: z.object({ name: z.string(), file: z.string(), sha256: z.string() }),
  request: requestSchema,
  policy: z
    .object({
      concurrency: z.int(),
      concurrencyReason: z.string(),
      model: z.string(),
      maxModelCalls: z.int(),
      quota: z.record(z.string(), z.number()),
    })
    .optional(),
  configHash: z.string(),
  testConfigurationHash: z.string(),
  driverHash: z.string(),
  environment: environmentSchema,
  cleanTree: z.record(z.string(), z.string()),
  candidates: z.object({
    total: z.int(),
    byModule: z.record(z.string(), z.int()),
    byKind: z.record(z.string(), z.int()),
    /** Every edit that was considered, and why the others were dropped. */
    raw: z.int().optional(),
    byReason: z.record(z.string(), z.int()).optional(),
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
  /** Doctests of selected files outside the declared modules, deselected and listed. */
  doctestsOutsideScope: z.array(z.string()),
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
  /** Absent in evidence recorded before target code was confined. */
  sandbox: z.object({ version: z.string(), profileHash: z.string() }).nullable().optional(),
  sourceIntact: z.boolean(),
  report: z
    .object({
      exitCode: z.int(),
      collected: z.int(),
      /** Absent in evidence recorded before doctests were scoped to the declared modules. */
      doctestsOutsideScope: z.array(z.string()).optional(),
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
  /** Why there is no reply at all, when it is not that the output limit was spent. */
  failure: z.string().optional(),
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
  outcome: z.enum(['generated', 'no-answer', 'refused-quota', 'failed', 'unknown']).optional(),
  tokens: z.union([z.record(z.string(), z.number()), z.literal('UNKNOWN')]).optional(),
});

/** What became of a survivor that was selected for test generation. */
export const resolutionSchema = z.enum([
  'accepted',
  'possibly-equivalent',
  'deferred-quota',
  'call-cap',
  'rejected',
  'not-attempted',
]);
export type Resolution = z.infer<typeof resolutionSchema>;

const detectionSchema = z.object({
  killed: z.int(),
  survived: z.int(),
  uncertain: z.int(),
  invalid: z.int(),
  timeouts: z.int(),
  /** killed / (killed + survived), or null without either. */
  detection: z.number().nullable(),
});
export type Detection = z.infer<typeof detectionSchema>;
export const remeasureSchema = z.object({
  tests: z.array(z.object({ file: z.string(), hash: z.string() })),
  durationMs: z.number(),
  results: z.array(resultSchema.extend({ id: z.string(), before: resultSchema.shape.outcome })),
  possiblyEquivalentExcluded: z.int(),
  before: detectionSchema,
  after: detectionSchema,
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
  survivors: z
    .array(
      z.object({
        mutantId: z.string(),
        kind: mutationKindSchema,
        file: z.string(),
        resolution: resolutionSchema,
        calls: z.int(),
        verifiedAttempts: z.int(),
        /** Null when no call produced an answer. */
        cycleMs: z.number().nullable(),
      }),
    )
    .optional(),
  remeasure: remeasureSchema.nullable().optional(),
  waitingMs: z.number().optional(),
});
export type TargetSummary = z.infer<typeof targetSummarySchema>;
