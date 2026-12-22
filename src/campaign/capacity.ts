import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { hash, readText } from '../evidence/files.js';
import { targetSummarySchema, type TargetSummary } from '../target/contracts.js';
import { isValidClass, outcomeClass, type OutcomeClass } from '../target/outcomes.js';
import { percentile, wilsonInterval } from '../target/stats.js';
import { THRESHOLDS, type CampaignConfig } from './config.js';
import { displayPath } from './queue.js';

const HOUR = 3600000;
const OVERHEADS = ['test-timeout', 'case-timeout', 'other-invalid'] as const;
export type OverheadClass = (typeof OVERHEADS)[number];

/** Find each committed benchmark in the given data directories, and check its content. */
export function loadBenchmarks(
  config: CampaignConfig,
  dataDirs: readonly string[],
): Record<string, TargetSummary> {
  return Object.fromEntries(
    config.targets.map((id) => {
      const benchmark = config.benchmarks[id];
      if (!benchmark) throw new Error(`No benchmark is configured for ${id}`);
      const path = dataDirs
        .map((directory) => join(directory, 'runs', benchmark.run, 'summary.json'))
        .find((item) => existsSync(item));
      if (path === undefined) throw new Error(`Benchmark ${benchmark.run} was not found`);
      const text = readText(path);
      if (hash(text) !== benchmark.summarySha256)
        throw new Error(`Benchmark hash mismatch: ${displayPath(path)}`);
      return [id, targetSummarySchema.parse(JSON.parse(text))];
    }),
  );
}

export interface TargetCapacity {
  target: string;
  eligible: number;
  sampled: number;
  valid: number;
  validRate: [number, number];
  medianMs: number;
  p90Ms: number;
  productiveHours: number;
  overheads: Record<
    OverheadClass,
    { count: number; rate: number; interval: [number, number]; medianMs: number; hours: number }
  >;
}
export interface Capacity {
  thresholdSet: CampaignConfig['thresholdSet'];
  required: { executionHours: number; totalHours: number | null };
  targets: TargetCapacity[];
  generation: {
    observedCalls: number;
    observedRefusals: number;
    plannedCalls: number;
    callsPerSurvivor: number;
    cycles: number;
    medianCycleMs: number;
    hours: number;
  };
  remeasurement: { acceptedRate: number; acceptedTests: number; medianMs: number; hours: number };
  executionHours: number;
  totalHours: number;
  passed: boolean;
  arithmetic: string[];
}

function targetCapacity(target: string, eligible: number, summary: TargetSummary): TargetCapacity {
  const measured = summary.results.map((result) => ({
    name: outcomeClass(result),
    durationMs: result.durationMs,
  }));
  const durations = (accept: (name: OutcomeClass) => boolean): number[] =>
    measured.filter((item) => accept(item.name)).map((item) => item.durationMs);
  const valid = durations(isValidClass);
  const sampled = measured.length;
  const validRate = wilsonInterval(valid.length, sampled);
  const medianMs = percentile(valid, 0.5);
  const overhead = (name: OverheadClass) => {
    const found = durations((item) => item === name);
    const rate = found.length / sampled;
    const median = found.length === 0 ? 0 : percentile(found, 0.5);
    const interval = wilsonInterval(found.length, sampled);
    const hours = (eligible * rate * median) / HOUR;
    return { count: found.length, rate, interval, medianMs: median, hours };
  };
  return {
    target,
    eligible,
    sampled,
    valid: valid.length,
    validRate,
    medianMs,
    p90Ms: percentile(valid, 0.9),
    productiveHours: (eligible * validRate[0] * medianMs) / HOUR,
    overheads: Object.fromEntries(
      OVERHEADS.map((name) => [name, overhead(name)]),
    ) as TargetCapacity['overheads'],
  };
}

const fixed = (value: number, digits = 2): string => value.toFixed(digits);
const seconds = (ms: number): string => `${fixed(ms / 1000)} s`;

function explainTarget(item: TargetCapacity): string[] {
  const { target, eligible, sampled, valid, validRate, medianMs, p90Ms } = item;
  return [
    `${target}: productive ${String(eligible)} eligible x ${fixed(validRate[0], 4)} (lower 95% Wilson bound of ${String(valid)}/${String(sampled)} valid; interval ${fixed(validRate[0], 4)}-${fixed(validRate[1], 4)}) x median ${seconds(medianMs)} = ${fixed(item.productiveHours)} h (p90 ${seconds(p90Ms)})`,
    ...OVERHEADS.map((name) => {
      const { count, rate, interval, medianMs: median, hours } = item.overheads[name];
      return `${target}: ${name} overhead, not productive: ${String(eligible)} x ${fixed(rate, 4)} (${String(count)}/${String(sampled)}; interval ${fixed(interval[0], 4)}-${fixed(interval[1], 4)}) x median ${seconds(median)} = ${fixed(hours)} h`;
    }),
  ];
}

/** Size the work from valid results only. Generation and remeasurement are counted once each. */
export function projectCapacity(
  config: CampaignConfig,
  eligible: Readonly<Record<string, number>>,
  benchmarks: Readonly<Record<string, TargetSummary>>,
): Capacity {
  const summaries = Object.values(benchmarks);
  const targets = Object.entries(benchmarks).map(([id, summary]) =>
    targetCapacity(id, eligible[id] ?? 0, summary),
  );
  const calls = summaries.flatMap((summary) => summary.modelCalls);
  const refusals = calls.filter((call) => call.outcome === 'refused-quota').length;
  const observedCalls = calls.filter((call) =>
    ['generated', 'no-answer'].includes(call.outcome ?? ''),
  ).length;
  const plannedCalls = Math.min(config.maxCallsTotal, observedCalls);
  const survivors = summaries
    .flatMap((summary) => summary.survivors ?? [])
    .filter((item) => item.cycleMs !== null);
  const callsPerSurvivor = survivors.length === 0 ? 0 : observedCalls / survivors.length;
  const cycles = callsPerSurvivor === 0 ? 0 : plannedCalls / callsPerSurvivor;
  const medianCycleMs =
    cycles === 0
      ? 0
      : percentile(
          survivors.map((item) => item.cycleMs ?? 0),
          0.5,
        );
  const acceptedRate =
    survivors.length === 0
      ? 0
      : survivors.filter((item) => item.resolution === 'accepted').length / survivors.length;
  const again = summaries.flatMap((summary) => summary.remeasure?.results ?? []);
  const remeasureMs =
    again.length === 0
      ? 0
      : percentile(
          again.map((item) => item.durationMs),
          0.5,
        );
  const acceptedTests = cycles * acceptedRate;
  const generationHours = (cycles * medianCycleMs) / HOUR;
  const remeasurementHours = (acceptedTests * remeasureMs) / HOUR;
  const executionHours = targets.reduce((sum, item) => sum + item.productiveHours, 0);
  const totalHours = executionHours + generationHours + remeasurementHours;
  const required = THRESHOLDS[config.thresholdSet];
  const passed =
    executionHours >= required.executionHours &&
    (required.totalHours === null || totalHours >= required.totalHours);
  const against = (value: number, limit: number | null): string =>
    limit === null ? 'no requirement' : `${value >= limit ? 'meets' : 'BELOW'} ${fixed(limit)} h`;
  return {
    thresholdSet: config.thresholdSet,
    required,
    targets,
    generation: {
      observedCalls,
      observedRefusals: refusals,
      plannedCalls,
      callsPerSurvivor,
      cycles,
      medianCycleMs,
      hours: generationHours,
    },
    remeasurement: {
      acceptedRate,
      acceptedTests,
      medianMs: remeasureMs,
      hours: remeasurementHours,
    },
    executionHours,
    totalHours,
    passed,
    arithmetic: [
      `threshold set applied: ${config.thresholdSet}`,
      ...targets.flatMap(explainTarget),
      `planned calls: lower of the ceiling ${String(config.maxCallsTotal)} and ${String(observedCalls)} calls observed with ${String(refusals)} refusals = ${String(plannedCalls)}`,
      `generation and verification: ${String(plannedCalls)} calls / ${fixed(callsPerSurvivor)} per survivor = ${fixed(cycles)} cycles x median ${seconds(medianCycleMs)} = ${fixed(generationHours, 3)} h`,
      `remeasurement: ${fixed(cycles)} cycles x ${fixed(acceptedRate)} accepted = ${fixed(acceptedTests)} tests x median ${seconds(remeasureMs)} = ${fixed(remeasurementHours, 3)} h`,
      `execution only: ${targets.map((item) => fixed(item.productiveHours)).join(' + ')} = ${fixed(executionHours)} h, ${against(executionHours, required.executionHours)}`,
      `total without overheads: ${fixed(executionHours)} + ${fixed(generationHours, 3)} + ${fixed(remeasurementHours, 3)} = ${fixed(totalHours)} h, ${against(totalHours, required.totalHours)}`,
    ],
  };
}

export const LIMITATIONS = [
  'Rates come from 30-mutant samples per target; every rate is shown with its 95% Wilson interval.',
  'The median ignores how often runaway mutants occur.',
  'The operator and module mix of the full queue may differ from the sample.',
  'Observed model availability may not hold overnight.',
];
