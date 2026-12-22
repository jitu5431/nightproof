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

/** Take survivors in turn from each operator, in a seeded order within each. */
export function spreadOverKinds(
  survivors: readonly Mutant[],
  count: number,
  seed: number,
): Mutant[] {
  const groups = new Map<string, { item: Mutant; key: string }[]>();
  for (const item of survivors) {
    const group = groups.get(item.kind) ?? [];
    group.push({ item, key: hash(`generate:${String(seed)}:${item.id}`) });
    groups.set(item.kind, group);
  }
  const ranked = [...groups.entries()]
    .sort(([a], [b]) => byCodeUnit(a, b))
    .flatMap(([, group], order) =>
      group
        .sort((a, b) => byCodeUnit(a.key, b.key))
        .map(({ item }, turn) => ({ item, turn, order })),
    );
  return ranked
    .sort((a, b) => a.turn - b.turn || a.order - b.order)
    .slice(0, count)
    .map(({ item }) => item);
}

/** The 95% Wilson score interval for a proportion. */
export function wilsonInterval(successes: number, total: number): [number, number] {
  if (total === 0) return [0, 1];
  const z = 1.96;
  const p = successes / total;
  const spread = z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total));
  const centre = p + (z * z) / (2 * total);
  const scale = 1 + (z * z) / total;
  return [Math.max(0, (centre - spread) / scale), Math.min(1, (centre + spread) / scale)];
}
export function wilsonLower(successes: number, total: number): number {
  return wilsonInterval(successes, total)[0];
}

export const REQUIRED_HOURS = 7 * 1.25;
/** Work that must remain even if no model call is possible: 7 h 15 min. */
export const REQUIRED_EXECUTION_HOURS = 7.25;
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

const MINIMUM_EQUIVALENT_FRACTION = 0.3;

/**
 * A projection that must not overstate the work: median times, the lower bound of the survival
 * rate, and no survivor work beyond the number of model calls known to be safe.
 */
export function projectConservatively(
  runs: readonly { manifest: TargetManifest; summary: TargetSummary }[],
  safeCalls: number,
  /** Other runs whose mutants were already executed, so they are no longer available work. */
  executed: readonly TargetManifest[] = [],
) {
  const survivors = runs.flatMap(({ summary }) => summary.survivors ?? []);
  const cycles = survivors.flatMap((item) => item.cycleMs ?? []);
  const answered = survivors.filter((item) => item.cycleMs !== null);
  if (answered.length === 0) throw new Error('No measured survivor cycle');
  const cycleMs = percentile(cycles, 0.5);
  const callsPerSurvivor =
    answered.reduce((total, item) => total + item.verifiedAttempts, 0) / answered.length;
  const review = answered.filter((item) => item.resolution === 'possibly-equivalent').length;
  let callsLeft = safeCalls;
  const targets = runs.map(({ manifest, summary }) => {
    const used = new Set(
      [manifest, ...executed]
        .filter((item) => item.target === manifest.target && item.commit === manifest.commit)
        .flatMap((item) => item.mutants.map((mutant) => mutant.id)),
    );
    const total = manifest.candidates.total - used.size;
    const sampled = summary.results.length;
    const timedOut = summary.results.filter(
      (item) => item.outcome === 'invalid' && /timeout|timed out/.test(item.reason),
    );
    const timeoutMs = timedOut.reduce((sum, item) => sum + item.durationMs, 0);
    const survived = summary.outcomes.survived;
    const survivalLower = wilsonLower(survived, sampled);
    const expectedSurvivors = total * survivalLower;
    const neededCalls = expectedSurvivors * callsPerSurvivor;
    const allowedCalls = Math.min(neededCalls, callsLeft);
    callsLeft -= allowedCalls;
    const executionHours = (total * summary.medianMs) / summary.concurrency / HOUR;
    const uncappedSurvivorHours = (expectedSurvivors * cycleMs) / HOUR;
    const survivorHours = ((allowedCalls / callsPerSurvivor) * cycleMs) / HOUR;
    const beforeAfterHours = (summary.remeasure?.durationMs ?? 0) / HOUR;
    return {
      target: manifest.target,
      run: manifest.runId,
      candidates: manifest.candidates.total,
      alreadyExecuted: used.size,
      remaining: total,
      medianMs: summary.medianMs,
      concurrency: summary.concurrency,
      sampled,
      /** Never part of the hours below. The projection assumes the sampled rate continues. */
      timeouts: {
        count: timedOut.length,
        measuredMs: timeoutMs,
        projectedOverheadHours: (total * timeoutMs) / sampled / summary.concurrency / HOUR,
      },
      survived,
      survivalLower,
      expectedSurvivors,
      neededCalls,
      allowedCalls,
      executionHours,
      survivorHours,
      uncappedSurvivorHours,
      beforeAfterHours,
      totalHours: executionHours + survivorHours + beforeAfterHours,
    };
  });
  const sum = (value: (item: (typeof targets)[number]) => number): number =>
    targets.reduce((total, item) => total + value(item), 0);
  const projectedHours = sum((item) => item.totalHours);
  const executionOnlyHours = sum((item) => item.executionHours);
  return {
    requiredExecutionOnlyHours: REQUIRED_EXECUTION_HOURS,
    executionOnlyHours,
    executionOnlySufficient: executionOnlyHours >= REQUIRED_EXECUTION_HOURS,
    requiredHours: REQUIRED_HOURS,
    projectedHours,
    projectedHoursWithoutCallCap:
      projectedHours + sum((item) => item.uncappedSurvivorHours - item.survivorHours),
    sufficient: projectedHours >= REQUIRED_HOURS,
    shortfallHours: Math.max(0, REQUIRED_HOURS - projectedHours),
    pooled: {
      measuredCycles: cycles.length,
      medianCycleMs: cycleMs,
      callsPerSurvivor,
      safeCalls,
      observedEquivalentFraction: review / answered.length,
      assumedEquivalentFraction: Math.max(MINIMUM_EQUIVALENT_FRACTION, review / answered.length),
    },
    targets,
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
