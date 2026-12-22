import { join } from 'node:path';
import { z } from 'zod';
import { assertRunId, hash, readJson } from '../evidence/files.js';
import { PROJECT_ROOT } from '../experiment/python.js';
import { byCodeUnit } from '../target/checkout.js';
import { REQUIRED_EXECUTION_HOURS, REQUIRED_HOURS } from '../target/stats.js';

const target = z.string().regex(/^[a-z][a-z0-9-]{0,30}$/);
const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

export const THRESHOLDS = {
  rehearsal: { executionHours: 20 / 60, totalHours: null },
  qualifying: { executionHours: REQUIRED_EXECUTION_HOURS, totalHours: REQUIRED_HOURS },
} as const;
export type ThresholdSet = keyof typeof THRESHOLDS;

export const sonarModeSchema = z.discriminatedUnion('mode', [
  z.object({
    mode: z.literal('snapshot'),
    target,
    projectKey: z.string(),
    snapshotId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/),
    sha256,
  }),
  z.object({ mode: z.literal('gate-fallback'), projectKey: z.string() }),
]);
export type SonarMode = z.infer<typeof sonarModeSchema>;

export const campaignConfigSchema = z
  .strictObject({
    version: z.literal(1),
    id: z.string().regex(/^[a-z][a-z0-9-]{0,24}$/),
    windowMinutes: z.number().positive().max(600),
    batchSize: z.int().min(1).max(100),
    /** Ceilings for the whole campaign, not promised availability. */
    maxCallsPerHour: z.int().min(0).max(200),
    maxCallsTotal: z.int().min(0).max(1000),
    maxAttempts: z.literal(2),
    backoffMs: z.int().positive(),
    maxBackoffMs: z.int().positive(),
    thresholdSet: z.enum(['rehearsal', 'qualifying']),
    targets: z.array(target).min(1),
    /** Fixed before the start and never adapted during a run. */
    ordering: z.strictObject({
      alternate: z.array(target).min(1),
      insert: target.nullable(),
      insertEvery: z.int().min(1),
    }),
    sonar: sonarModeSchema,
    /** The stored benchmark whose measured durations size each target. */
    benchmarks: z.record(target, z.strictObject({ run: z.string(), summarySha256: sha256 })),
    disclosures: z.array(z.string()),
  })
  .refine(
    ({ targets, ordering: { alternate, insert } }) =>
      JSON.stringify([...alternate, ...(insert === null ? [] : [insert])].sort(byCodeUnit)) ===
      JSON.stringify([...targets].sort(byCodeUnit)),
    'The ordering must name every target exactly once',
  );
export type CampaignConfig = z.infer<typeof campaignConfigSchema>;

/** Which thresholds an ID must use, so that a qualifying ID can never be started on easier ones. */
export function requiredThresholdSet(id: string): ThresholdSet {
  return /^(rehearsal|demo)-/.test(id) ? 'rehearsal' : 'qualifying';
}

export function loadCampaignConfig(id: string): CampaignConfig {
  assertRunId(id);
  const path = join(PROJECT_ROOT, 'campaigns', `${id}.json`);
  const config = readJson(path, campaignConfigSchema);
  if (config.id !== id) throw new Error('Campaign configuration identity mismatch');
  return config;
}
export function campaignHash(config: CampaignConfig): string {
  return hash(JSON.stringify(config));
}
