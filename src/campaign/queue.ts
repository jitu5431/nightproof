import { existsSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { atomicWrite, canonicalPath, hash, readJson, readText } from '../evidence/files.js';
import { driverHash } from '../target/cases.js';
import { byCodeUnit, type PinnedTarget } from '../target/checkout.js';
import { testConfigurationHash } from '../target/config.js';
import { mutantSchema, targetManifestSchema, type Mutant } from '../target/contracts.js';
import { enumerateMutants, pinnedSources } from '../target/enumeration.js';
import type { Enumeration } from '../target/hooks.js';
import type { CampaignConfig } from './config.js';
import { IntegrityError } from './integrity.js';

export function displayPath(path: string): string {
  const home = homedir();
  return path === home || path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
}
const realPath = (path: string): string =>
  path.startsWith('~/') ? join(homedir(), path.slice(2)) : path;

export const exclusionSchema = z.object({
  source: z.enum(['data-directory', 'exclude-from']),
  path: z.string(),
  sha256: z.string(),
  mutants: z.array(z.string()),
});
export type Exclusion = z.infer<typeof exclusionSchema>;
export const exclusionsSchema = z.array(exclusionSchema);

/** Only what identifies executed mutants; runs of the bundled sample have none. */
const looseManifestSchema = z.object({
  mutants: z.array(z.object({ id: z.string() })).optional(),
});

/** Every mutant of every run in this data directory and in the named ones. */
export function collectExclusions(dataDir: string, excludeFrom: readonly string[]): Exclusion[] {
  const own = canonicalPath(dataDir);
  const others = [...new Set(excludeFrom.map(canonicalPath))].filter((path) => path !== own);
  return [own, ...others].flatMap((directory) => {
    const runs = join(directory, 'runs');
    if (!existsSync(runs)) {
      if (directory === own) return [];
      throw new Error(`No runs to exclude in ${displayPath(directory)}`);
    }
    return readdirSync(runs)
      .sort(byCodeUnit)
      .map((run) => join(runs, run, 'manifest.json'))
      .filter((path) => existsSync(path))
      .map((path): Exclusion => {
        const text = readText(path);
        const { mutants = [] } = looseManifestSchema.parse(JSON.parse(text));
        return {
          source: directory === own ? 'data-directory' : 'exclude-from',
          path: displayPath(path),
          sha256: hash(text),
          mutants: mutants.map((mutant) => mutant.id),
        };
      });
  });
}

/** The exclusions were decided once; a source that has changed since then stops the campaign. */
export function verifyExclusions(exclusions: readonly Exclusion[]): void {
  for (const { path, sha256 } of exclusions) {
    const real = realPath(path);
    if (!existsSync(real) || hash(readText(real)) !== sha256)
      throw new IntegrityError(`An exclusion source changed after the start: ${path}`);
  }
}

const enumerationFileSchema = z.object({
  key: z.string(),
  all: z.array(mutantSchema),
  rejected: targetManifestSchema.shape.candidates.shape.rejected,
});
const candidatesPath = (directory: string, id: string): string =>
  join(directory, 'candidates', `${id}.json`);
function enumerationKey({ config }: PinnedTarget): string {
  const { id, commit } = config;
  return hash(JSON.stringify([id, commit, driverHash(), testConfigurationHash(config), config]));
}

/** Enumerate a target once per campaign. Every batch then shares the stored, hashed result. */
export async function prepareEnumeration(
  directory: string,
  target: PinnedTarget,
): Promise<Enumeration> {
  const path = candidatesPath(directory, target.config.id);
  const key = enumerationKey(target);
  if (existsSync(path)) {
    const saved = readJson(path, enumerationFileSchema);
    if (saved.key === key) return saved;
  }
  const work = join(directory, 'work');
  mkdirSync(work, { recursive: true, mode: 0o700 });
  const { sources } = await pinnedSources(target, work);
  const found = await enumerateMutants(target.config, sources);
  rmSync(work, { recursive: true, force: true });
  atomicWrite(path, `${JSON.stringify({ key, ...found })}\n`);
  return found;
}

export function frozenEnumeration(
  directory: string,
  target: PinnedTarget,
  sha256: string,
): Enumeration {
  const text = readText(candidatesPath(directory, target.config.id));
  if (hash(text) !== sha256) throw new IntegrityError('The frozen mutant list has changed');
  const saved = enumerationFileSchema.parse(JSON.parse(text));
  if (saved.key !== enumerationKey(target))
    throw new IntegrityError('Target or driver identity changed after the campaign started');
  return saved;
}

export const NO_SONAR = 'enumeration order, no SonarQube data';
export const queueSchema = z.object({
  version: z.literal(1),
  campaignId: z.string(),
  ordering: z.object({
    alternate: z.array(z.string()),
    insert: z.string().nullable(),
    insertEvery: z.int(),
  }),
  targets: z.record(
    z.string(),
    z.object({
      enumerated: z.int(),
      eligible: z.int(),
      excluded: z.int(),
      order: z.string(),
      enumerationSha256: z.string(),
    }),
  ),
  exclusions: z.array(
    z.object({
      source: exclusionSchema.shape.source,
      path: z.string(),
      sha256: z.string(),
      count: z.int(),
      perTarget: z.record(z.string(), z.int()),
    }),
  ),
  batches: z.array(
    z.object({ id: z.string(), target: z.string(), mutants: z.array(z.string()).min(1) }),
  ),
});
export type Queue = z.infer<typeof queueSchema>;
export type QueueBatch = Queue['batches'][number];

/** Alternate the main targets, insert the other one at a fixed rate, then run what is left. */
export function interleave(
  batches: Readonly<Record<string, readonly QueueBatch[]>>,
  { alternate, insert, insertEvery }: CampaignConfig['ordering'],
): QueueBatch[] {
  const main = alternate.map((id) => [...(batches[id] ?? [])]);
  const inserted = [...(insert === null ? [] : (batches[insert] ?? []))];
  const result: QueueBatch[] = [];
  let turn = 0;
  let sinceInsert = 0;
  while (main.some((items) => items.length > 0)) {
    const next = main[turn++ % main.length]?.shift();
    if (!next) continue;
    result.push(next);
    if (++sinceInsert < insertEvery) continue;
    result.push(...inserted.splice(0, 1));
    sinceInsert = 0;
  }
  return [...result, ...inserted];
}

export interface TargetOrder {
  label: string;
  mutants: readonly Mutant[];
}

/** Deterministic: the same enumerations, exclusions and order always give the same queue. */
export function buildQueue(
  config: CampaignConfig,
  directory: string,
  exclusions: readonly Exclusion[],
  enumerations: Readonly<Record<string, Enumeration>>,
  order: (target: string, eligible: readonly Mutant[]) => TargetOrder,
): Queue {
  const executed = new Set(exclusions.flatMap((item) => item.mutants));
  const targets: Queue['targets'] = {};
  const batches: Record<string, QueueBatch[]> = {};
  const known: Record<string, Set<string>> = {};
  for (const id of config.targets) {
    const all = enumerations[id]?.all ?? [];
    known[id] = new Set(all.map((mutant) => mutant.id));
    const eligible = all.filter((mutant) => !executed.has(mutant.id));
    const { label, mutants } = order(id, eligible);
    if (mutants.length !== eligible.length)
      throw new IntegrityError('Prioritisation must keep every eligible mutant');
    targets[id] = {
      enumerated: all.length,
      eligible: eligible.length,
      excluded: all.length - eligible.length,
      order: label,
      enumerationSha256: hash(readText(candidatesPath(directory, id))),
    };
    const count = Math.ceil(mutants.length / config.batchSize);
    batches[id] = Array.from({ length: count }, (_, index) => ({
      id: `${config.id}-${id}-b${String(index + 1).padStart(3, '0')}`,
      target: id,
      mutants: mutants
        .slice(index * config.batchSize, (index + 1) * config.batchSize)
        .map((mutant) => mutant.id),
    }));
  }
  return {
    version: 1,
    campaignId: config.id,
    ordering: config.ordering,
    targets,
    exclusions: exclusions.map(({ source, path, sha256, mutants }) => ({
      source,
      path,
      sha256,
      count: mutants.length,
      perTarget: Object.fromEntries(
        config.targets.map((id) => [id, mutants.filter((item) => known[id]?.has(item)).length]),
      ),
    })),
    batches: interleave(batches, config.ordering),
  };
}
