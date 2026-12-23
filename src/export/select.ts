import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { readJson } from '../evidence/files.js';
import { byCodeUnit } from '../target/checkout.js';

export interface Selected {
  /** Relative to the data folder. */
  source: string;
  /** Relative to the exported folder. */
  path: string;
  category: string;
}
export interface Selection {
  files: Selected[];
  /** Files that are not exported, but whose hashes are published. */
  excluded: string[];
  /** Transient files that are only counted. */
  transient: Record<string, number>;
}

const CAMPAIGN_FILES = [
  'campaign-events.jsonl',
  'campaign-summary.json',
  'campaign.json',
  'queue.json',
  'exclusions.json',
  'sonar-decisions.json',
  'priorities.json',
  'omega-journal.jsonl',
];
const BATCH_FILES = ['manifest.json', 'summary.json', 'baseline.json'];
const ATTEMPT = /^experiments\/m-[0-9a-f]+\/attempt-\d+\//;
/** What a killed process left behind, kept before the rerun. */
const INTERRUPTED = /^(experiments\/m-[0-9a-f]+\/)?interrupted-\d+\//;
/** The rerun's own result and test runs, which are published for interrupted experiments. */
const RERUN_FILE = /^(result\.json|mutant\.diff|existing-\d+\.json)$/;
const CALL_FILE =
  /^(candidate\.(py|json)|verdict\.json|generation\.prompt\.txt|generation\.(refused-\d+\.)?command\.json)$/;

const sonarSchema = z.object({
  config: z.object({
    sonar: z.object({
      mode: z.string(),
      target: z.string().optional(),
      snapshotId: z.string().optional(),
    }),
  }),
});
const acceptedSchema = z.object({ accepted: z.boolean() });

function transientReason(name: string, isDirectory: boolean): string | null {
  if (isDirectory) return name === 'work' ? 'work' : null;
  if (name.startsWith('lock.')) return 'lock';
  return /\.sqlite(-\w+)?$/.test(name) ? 'sqlite' : null;
}

/** Every regular file below a folder, sorted, without the transient ones. Links are refused. */
export function listFiles(
  root: string,
  prefix: string,
  transient: Record<string, number> = {},
): string[] {
  const entries = readdirSync(join(root, prefix), { withFileTypes: true });
  return entries
    .sort((a, b) => byCodeUnit(a.name, b.name))
    .flatMap((entry) => {
      const path = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      const reason = transientReason(entry.name, entry.isDirectory());
      if (reason !== null) {
        transient[reason] = (transient[reason] ?? 0) + 1;
        return [];
      }
      if (entry.isDirectory()) return listFiles(root, path, transient);
      if (!entry.isFile()) throw new Error(`Not a regular file: ${path}`);
      return [path];
    });
}

/** Decide what is published. Everything else that is not transient is listed with its hash. */
export function selectFiles(dataDir: string, campaign: string): Selection {
  const base = `campaigns/${campaign}`;
  if (!existsSync(join(dataDir, base, 'campaign.json'))) throw new Error('No such campaign');
  const transient: Record<string, number> = {};
  const files: Selected[] = [];
  const excluded: string[] = [];
  const add = (source: string, path: string, category: string): void => {
    files.push({ source, path, category });
  };

  const { sonar } = readJson(join(dataDir, base, 'campaign.json'), sonarSchema).config;
  const usesSnapshot = sonar.mode === 'snapshot';
  const required = CAMPAIGN_FILES.filter(
    (name) => usesSnapshot || !['sonar-decisions.json', 'priorities.json'].includes(name),
  );
  const found = listFiles(dataDir, base, transient);
  for (const name of required)
    if (!found.includes(`${base}/${name}`)) throw new Error(`Campaign file is missing: ${name}`);
  for (const source of found) {
    const name = source.slice(base.length + 1);
    if (required.includes(name)) add(source, name, 'campaign');
    else if (name.startsWith('preflight/')) add(source, name, 'preflight');
    else excluded.push(source);
  }
  if (usesSnapshot) {
    const folder = `sonar/${sonar.target ?? ''}/${sonar.snapshotId ?? ''}`;
    for (const source of listFiles(dataDir, folder, transient))
      add(source, `sonar/${source.slice(`sonar/${sonar.target ?? ''}/`.length)}`, 'sonarqube');
  }

  const licences = new Set<string>();
  let profile = false;
  const batches = readdirSync(join(dataDir, 'runs'))
    .filter((name) => name.startsWith(`${campaign}-`))
    .sort(byCodeUnit);
  for (const batch of batches) {
    const accepted = (attempt: string): boolean => {
      const verdict = join(dataDir, 'runs', batch, attempt, 'verdict.json');
      return existsSync(verdict) && readJson(verdict, acceptedSchema).accepted;
    };
    const stored = listFiles(dataDir, `runs/${batch}`, transient);
    const nameOf = (source: string): string => source.slice(`runs/${batch}/`.length);
    const interrupted = new Set(
      stored.flatMap((source) => INTERRUPTED.exec(nameOf(source))?.[1] ?? []),
    );
    const isInterruption = (name: string): boolean =>
      INTERRUPTED.test(name) ||
      [...interrupted].some(
        (folder) => name.startsWith(folder) && RERUN_FILE.test(name.slice(folder.length)),
      );
    for (const source of stored) {
      const name = nameOf(source);
      const path = `batches/${batch}/${name}`;
      const attempt = ATTEMPT.exec(name)?.[0] ?? null;
      const rest = attempt === null ? '' : name.slice(attempt.length);
      if (BATCH_FILES.includes(name)) add(source, path, 'batch');
      else if (/^patches\/[^/]+\.patch$/.test(name)) add(source, path, 'patch');
      else if (/^remeasure\/[^/]+\/result\.json$/.test(name)) add(source, path, 'remeasurement');
      else if (isInterruption(name)) add(source, path, 'interruption');
      else if (CALL_FILE.test(rest)) add(source, path, 'model-call');
      else if (attempt !== null && /^cases\/[^/]+\.json$/.test(rest) && accepted(attempt))
        add(source, path, 'accepted-test-case');
      else if (/^LICENSE\.[\w-]+$/.test(name) && !licences.has(name)) {
        licences.add(name);
        add(source, `licences/${name}`, 'licence');
      } else if (!profile && rest === 'cases/generated-original-1.sb' && accepted(attempt ?? '')) {
        profile = true;
        add(source, 'sandbox/representative-profile.sb', 'sandbox-profile');
      } else excluded.push(source);
    }
  }
  files.sort((a, b) => byCodeUnit(a.path, b.path));
  return { files, excluded: excluded.sort(byCodeUnit), transient };
}
