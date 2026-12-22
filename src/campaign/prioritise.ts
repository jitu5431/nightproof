import { join } from 'node:path';
import { z } from 'zod';
import { hash, readText } from '../evidence/files.js';
import { PROJECT_ROOT, pythonJson } from '../experiment/python.js';
import { byCodeUnit, type PinnedTarget } from '../target/checkout.js';
import type { Mutant } from '../target/contracts.js';
import { pinnedSources } from '../target/enumeration.js';
import type { CampaignConfig } from './config.js';
import { NO_SONAR, type TargetOrder } from './queue.js';
import { loadSnapshot, type SonarData, type SonarIssue } from './sonar.js';

export const GATE_FALLBACK =
  'SonarQube gate-fallback: weaker than target-level prioritisation; SonarQube did not order mutants.';
export const SPANS_HELPER = join(PROJECT_ROOT, 'python/nightproof_spans.py');
const WEIGHTS = { BLOCKER: 5, CRITICAL: 4, MAJOR: 3, MINOR: 2, INFO: 1 } as const;
const TOP = 50;

export const spansSchema = z.array(z.object({ name: z.string(), start: z.int(), end: z.int() }));
export type Span = z.infer<typeof spansSchema>[number];

/** The innermost function that contains a line. */
export function enclosing(spans: readonly Span[], line: number | null): Span | null {
  if (line === null) return null;
  return spans
    .filter((span) => span.start <= line && line <= span.end)
    .reduce<Span | null>((best, span) => (best && best.start >= span.start ? best : span), null);
}

export interface Priority {
  mutantId: string;
  tier: 1 | 2 | 3;
  score: number;
  codeSmells: number;
  file: string;
  function: string | null;
  cognitiveComplexity: number | null;
  reasons: {
    rule: string;
    issue: string;
    severity: string;
    line: number | null;
    message: string;
  }[];
  binding: SonarData['snapshot']['binding'];
}

function priorityOf(mutant: Mutant, spans: readonly Span[], data: SonarData): Priority {
  const own = enclosing(spans, mutant.line);
  const issues: SonarIssue[] = own
    ? data.issues.filter(
        (issue) => issue.path === mutant.file && enclosing(spans, issue.line) === own,
      )
    : [];
  const measures = data.measures[mutant.file];
  const cognitive = measures?.['cognitive_complexity'] ?? null;
  const lines = measures?.['ncloc'] ?? 0;
  const codeSmells = measures?.['code_smells'] ?? 0;
  const density = lines > 0 ? (cognitive ?? 0) / lines : 0;
  const about = {
    mutantId: mutant.id,
    codeSmells,
    file: mutant.file,
    function: own?.name ?? null,
    cognitiveComplexity: cognitive,
    binding: data.snapshot.binding,
  };
  if (issues.length > 0)
    return {
      ...about,
      tier: 1,
      score: issues.reduce((sum, issue) => sum + WEIGHTS[issue.severity], 0),
      reasons: issues.map(({ rule, key, severity, line, message }) => ({
        rule,
        issue: key,
        severity,
        line,
        message: message.slice(0, 200),
      })),
    };
  return { ...about, tier: density > 0 || codeSmells > 0 ? 2 : 3, score: density, reasons: [] };
}

/** Tier, then score, then code smells, then the stable ID. */
export function rank(
  mutants: readonly Mutant[],
  spans: Readonly<Record<string, readonly Span[]>>,
  data: SonarData,
): Priority[] {
  return mutants
    .map((mutant) => priorityOf(mutant, spans[mutant.file] ?? [], data))
    .sort(
      (a, b) =>
        a.tier - b.tier ||
        b.score - a.score ||
        b.codeSmells - a.codeSmells ||
        byCodeUnit(a.mutantId, b.mutantId),
    );
}

export function decide(ranked: readonly Priority[], eligible: readonly Mutant[], data: SonarData) {
  const before = new Map(eligible.map((mutant, index) => [mutant.id, index + 1]));
  const moves = ranked.map((item, index) => ({
    ...item,
    rank: index + 1,
    defaultRank: before.get(item.mutantId) ?? 0,
  }));
  const inTier = (tier: number): number => ranked.filter((item) => item.tier === tier).length;
  const { snapshot, sha256 } = data;
  const paths = new Set(eligible.map((mutant) => mutant.file));
  return {
    version: 1,
    snapshot: {
      id: snapshot.id,
      sha256,
      projectKey: snapshot.projectKey,
      analysis: snapshot.analysis,
      binding: snapshot.binding,
      unmatched: snapshot.unmatched,
    },
    note: 'SonarQube orders mutants only. It never influences a verdict.',
    spansHelperSha256: hash(readText(SPANS_HELPER)),
    tiers: { 1: inTier(1), 2: inTier(2), 3: inTier(3) },
    promoted: moves.filter((item) => item.rank < item.defaultRank).length,
    demoted: moves.filter((item) => item.rank > item.defaultRank).length,
    unchanged: moves.filter((item) => item.rank === item.defaultRank).length,
    issuesOutsideMutatedFiles: data.issues
      .filter((issue) => !paths.has(issue.path))
      .map(({ key, rule, path }) => ({ key, rule, path })),
    top: {
      sonarOrder: moves.slice(0, TOP),
      defaultOrder: eligible.slice(0, TOP).map((mutant) => mutant.id),
    },
    promotions: moves
      .filter((item) => item.tier === 1 && item.rank < item.defaultRank)
      .map((item) => ({
        mutantId: item.mutantId,
        from: item.defaultRank,
        to: item.rank,
        file: item.file,
        function: item.function,
        findings: item.reasons.map(({ rule, issue }) => ({ rule, issue })),
      })),
  };
}
export type Decisions = ReturnType<typeof decide>;

export interface Plan {
  order: (target: string, eligible: readonly Mutant[]) => TargetOrder;
  /** What SonarQube changed, once the order has been asked for. */
  record: () => { decisions: Decisions; priorities: Priority[] } | null;
}

/** The order of every target. Without a snapshot of a target its enumeration order stays. */
export async function planOrder(
  config: CampaignConfig,
  dataDir: string,
  workDirectory: string,
  targetOf: (id: string) => PinnedTarget,
): Promise<Plan> {
  const { sonar } = config;
  if (sonar.mode === 'gate-fallback')
    return {
      order: (_target, eligible) => ({ label: GATE_FALLBACK, mutants: eligible }),
      record: () => null,
    };
  const target = targetOf(sonar.target);
  const data = loadSnapshot(dataDir, sonar, target.config.commit);
  const { sources } = await pinnedSources(target, workDirectory);
  const spans: Record<string, Span[]> = {};
  for (const file of target.config.modules)
    spans[file] = await pythonJson('function_spans', { source: sources[file] }, spansSchema, {
      driver: SPANS_HELPER,
      maxOutputBytes: 4 * 1024 * 1024,
    });
  let recorded: ReturnType<Plan['record']> = null;
  return {
    order: (id, eligible) => {
      if (id !== sonar.target) return { label: NO_SONAR, mutants: eligible };
      const priorities = rank(eligible, spans, data);
      const byId = new Map(eligible.map((mutant) => [mutant.id, mutant]));
      recorded = { decisions: decide(priorities, eligible, data), priorities };
      return {
        label: `SonarQube order, binding ${data.snapshot.binding}`,
        mutants: priorities.flatMap((item) => byId.get(item.mutantId) ?? []),
      };
    },
    record: () => recorded,
  };
}
