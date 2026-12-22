import { hash } from '../evidence/files.js';
import { byCodeUnit } from './checkout.js';
import type { Mutant, TargetManifest, TargetSummary } from './contracts.js';

/** Nearest-rank percentile of measured values. */
export function percentile(values: readonly number[], fraction: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const value = sorted[Math.max(0, Math.ceil(sorted.length * fraction) - 1)];
  if (value === undefined) throw new Error('No measurements');
  return value;
}

/**
 * Systematic sampling over candidates ordered by module and operator, which allocates the
 * sample proportionally to both. The seed decides the order within a stratum and the start.
 */
export function stratifiedSample(
  candidates: readonly Mutant[],
  count: number,
  seed: number,
): Mutant[] {
  if (count >= candidates.length) return [...candidates];
  const key = (item: Mutant): string =>
    [item.file, item.kind, hash(`${String(seed)}:${item.id}`)].join('\0');
  const ordered = candidates
    .map((item) => ({ item, key: key(item) }))
    .sort((a, b) => byCodeUnit(a.key, b.key));
  const start = Number.parseInt(hash(`start:${String(seed)}`).slice(0, 8), 16) / 2 ** 32;
  return Array.from({ length: count }, (_, index) => {
    const chosen = ordered[Math.floor(((index + start) * ordered.length) / count)];
    if (!chosen) throw new Error('Sampling out of range');
    return chosen.item;
  });
}

export const REQUIRED_HOURS = 7 * 1.25;
const HOUR = 3600000;

export interface Projection {
  target: string;
  benchmarkRun: string;
  candidates: number;
  sampled: number;
  medianMs: number;
  p90Ms: number;
  concurrency: number;
  survivalRate: number;
  /** Median measured cycle, or null when no survivor cycle was measured. */
  survivorCycleMs: number | null;
  executionHours: number;
  survivorHours: number | null;
}

/** Project one target's genuine work from its stored benchmark. */
export function project(
  manifest: TargetManifest,
  summary: TargetSummary,
  survivorCyclesMs: readonly number[],
): Projection {
  if (manifest.request.mode !== 'benchmark') throw new Error('A benchmark run is required');
  const candidates = manifest.candidates.total;
  const cycle = survivorCyclesMs.length > 0 ? percentile(survivorCyclesMs, 0.5) : null;
  return {
    target: manifest.target,
    benchmarkRun: manifest.runId,
    candidates,
    sampled: summary.results.length,
    medianMs: summary.medianMs,
    p90Ms: summary.p90Ms,
    concurrency: summary.concurrency,
    survivalRate: summary.survivalRate,
    survivorCycleMs: cycle,
    executionHours: (candidates * summary.medianMs) / summary.concurrency / HOUR,
    survivorHours: cycle === null ? null : (candidates * summary.survivalRate * cycle) / HOUR,
  };
}

export function combineProjections(items: readonly Projection[]): {
  requiredHours: number;
  projectedHours: number;
  survivorWorkKnown: boolean;
  sufficient: boolean;
  shortfallHours: number;
  targets: readonly Projection[];
} {
  const projectedHours = items.reduce(
    (total, item) => total + item.executionHours + (item.survivorHours ?? 0),
    0,
  );
  return {
    requiredHours: REQUIRED_HOURS,
    projectedHours,
    survivorWorkKnown: items.every((item) => item.survivorHours !== null),
    sufficient: projectedHours >= REQUIRED_HOURS,
    shortfallHours: Math.max(0, REQUIRED_HOURS - projectedHours),
    targets: items,
  };
}
