import { z } from 'zod';

const id = z.string().min(1).max(200);
const timestamp = z.iso.datetime();
export const jsonObjectSchema = z.record(z.string(), z.json());
export type JsonObject = z.infer<typeof jsonObjectSchema>;

export const repositorySchema = z.object({
  id,
  path: z.string().min(1),
  revision: z.string().min(1),
  language: z.literal('python'),
  isSample: z.boolean(),
});
export type Repository = z.infer<typeof repositorySchema>;

export const runSchema = z.object({
  id,
  repository: repositorySchema,
  status: z.enum(['pending', 'running', 'paused', 'succeeded', 'failed']),
  mode: z.enum(['offline-fixture', 'live']),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type Run = z.infer<typeof runSchema>;

export const mutationSchema = z.object({
  id,
  file: z.string().min(1),
  line: z.int().positive(),
  operator: z.string().min(1),
  original: z.string(),
  replacement: z.string(),
  fingerprint: z.string().min(1),
  status: z.enum([
    'pending',
    'killed',
    'survived',
    'uncertain',
    'invalid',
    'timeout',
    'equivalent-review',
  ]),
});
export type Mutation = z.infer<typeof mutationSchema>;

export const testResultSchema = z.object({
  id,
  status: z.enum(['passed', 'failed', 'error', 'timeout', 'cancelled']),
  command: z.array(z.string()).min(1),
  exitCode: z.int().nullable(),
  durationMs: z.number().nonnegative(),
  evidencePath: z.string().min(1),
  startedAt: timestamp,
});
export type TestResult = z.infer<typeof testResultSchema>;

export const experimentSchema = z.object({
  id,
  runId: id,
  mutation: mutationSchema,
  status: z.enum(['pending', 'running', 'completed', 'failed']),
  attempts: z.int().nonnegative(),
  result: testResultSchema.nullable(),
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type Experiment = z.infer<typeof experimentSchema>;

export const generatedTestSchema = z.object({
  id,
  experimentId: id,
  relativePath: z.string().min(1),
  content: z.string().min(1),
  generator: z.literal('tirion'),
  status: z.enum(['candidate', 'verified', 'rejected']),
  createdAt: timestamp,
});
export type GeneratedTest = z.infer<typeof generatedTestSchema>;

export const verificationResultSchema = z.object({
  id,
  generatedTestId: id,
  verifierId: id,
  baseline: testResultSchema,
  mutant: testResultSchema,
  accepted: z.boolean(),
  reason: z.string().min(1),
  createdAt: timestamp,
});
export type VerificationResult = z.infer<typeof verificationResultSchema>;

export const checkpointSchema = z.object({
  id,
  runId: id,
  workflowVersion: z.string().min(1),
  sequence: z.int().nonnegative(),
  snapshot: jsonObjectSchema,
  createdAt: timestamp,
});
export type Checkpoint = z.infer<typeof checkpointSchema>;

export const executionEventSchema = z.object({
  id,
  runId: id,
  timestamp,
  kind: z.string().min(1),
  role: z.string().min(1).nullable(),
  evidence: jsonObjectSchema,
});
export type ExecutionEvent = z.infer<typeof executionEventSchema>;
