import { z } from 'zod';
import { commandResultSchema } from '../execution/process.js';

export const EXPERIMENT_VERSION = 'sample-boundary-v1/omega-1.9.0';
export const GENERATED_FILE = 'test_generated_boundary.py';
export const planSchema = z.object({
  original: z.string(),
  mutated: z.string(),
  line: z.int().positive(),
  column: z.int().nonnegative(),
  diff: z.string(),
});
export type MutationPlan = z.infer<typeof planSchema>;
export const candidateSchema = z.object({
  testName: z.string(),
  assertionLine: z.int().positive(),
  testId: z.string(),
});
export type Candidate = z.infer<typeof candidateSchema>;
export const pytestReportSchema = z.object({
  exitCode: z.int(),
  collected: z.int().nonnegative(),
  nodeIds: z.array(z.string()),
  collectionErrors: z.array(z.string()),
  reports: z.array(
    z.object({
      nodeId: z.string(),
      phase: z.enum(['setup', 'call', 'teardown']),
      outcome: z.enum(['passed', 'failed', 'skipped']),
      exceptionType: z.string().nullable(),
      exceptionMessage: z.string().nullable(),
      path: z.string().nullable(),
      line: z.int().nullable(),
    }),
  ),
});
export type PytestReport = z.infer<typeof pytestReportSchema>;
export const caseSchema = z.object({
  name: z.string(),
  fingerprint: z.string(),
  command: commandResultSchema,
  report: pytestReportSchema.nullable(),
  sourceIntact: z.boolean(),
});
export type TestCaseEvidence = z.infer<typeof caseSchema>;
export const manifestSchema = z.object({
  version: z.literal(EXPERIMENT_VERSION),
  runId: z.string(),
  experimentId: z.string(),
  createdAt: z.iso.datetime(),
  sourceDirectory: z.string(),
  sourceHash: z.string(),
  testsHash: z.string(),
  mutatedHash: z.string(),
  driverHash: z.string(),
  dependenciesHash: z.string(),
  pythonIdentity: z.string(),
  timeoutMs: z.int().positive(),
  plan: planSchema,
});
export type Manifest = z.infer<typeof manifestSchema>;
export const verificationSchema = z.object({
  runId: z.string(),
  experimentId: z.string(),
  verifiedAt: z.iso.datetime(),
  outcome: z.enum(['verified', 'already-detected']),
  accepted: z.boolean(),
  generatedHash: z.string().nullable(),
  testId: z.string().nullable(),
  cases: z.array(z.string()),
  patchPath: z.string().nullable(),
});
export type Verification = z.infer<typeof verificationSchema>;
