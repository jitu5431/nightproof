import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { atomicWrite, hash, readText } from '../evidence/files.js';
import { byCodeUnit } from '../target/checkout.js';
import type { SonarMode } from './config.js';
import { IntegrityError } from './integrity.js';

export const SONAR_API = 'https://sonarcloud.io/api';
const PAGE = 500;
const METRICS = 'cognitive_complexity,complexity,ncloc,code_smells,bugs,vulnerabilities';
export type SnapshotMode = Extract<SonarMode, { mode: 'snapshot' }>;
export type Binding = 'VERIFIED' | 'UNVERIFIED';
export type FetchText = (url: string) => Promise<string>;

const analysesSchema = z.object({
  analyses: z.array(
    z.object({ key: z.string(), date: z.string(), revision: z.string().optional() }),
  ),
});
const issuesSchema = z.object({
  paging: z.object({ total: z.int() }),
  issues: z.array(
    z.object({
      key: z.string(),
      rule: z.string(),
      severity: z.enum(['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'INFO']),
      component: z.string(),
      line: z.int().optional(),
      message: z.string(),
    }),
  ),
});
const measuresSchema = z.object({
  paging: z.object({ total: z.int() }),
  components: z.array(
    z.object({
      key: z.string(),
      measures: z.array(z.object({ metric: z.string(), value: z.string().optional() })),
    }),
  ),
});
export type SonarIssue = Omit<
  z.infer<typeof issuesSchema>['issues'][number],
  'component' | 'line'
> & { path: string; line: number | null };

const snapshotSchema = z.object({
  version: z.literal(1),
  id: z.string(),
  target: z.string(),
  projectKey: z.string(),
  fetchedAt: z.iso.datetime(),
  commit: z.string(),
  analysis: z.object({ key: z.string(), date: z.string(), revision: z.string().nullable() }),
  binding: z.enum(['VERIFIED', 'UNVERIFIED']),
  /** SHA-256 of every raw response. */
  files: z.record(z.string(), z.string()),
  counts: z.object({ issues: z.int(), measuredFiles: z.int(), ncloc: z.number() }),
  /** Paths that SonarQube reports but the pinned commit does not contain. */
  unmatched: z.array(z.string()),
});
export type Snapshot = z.infer<typeof snapshotSchema>;
export interface SonarData {
  snapshot: Snapshot;
  sha256: string;
  issues: SonarIssue[];
  measures: Record<string, Record<string, number>>;
}

/** Another revision is no data at all. A missing one may order mutants, but stays labelled. */
export function bindingOf(revision: string | null | undefined, commit: string): Binding {
  if (revision === null || revision === undefined || revision === '') return 'UNVERIFIED';
  if (revision !== commit)
    throw new IntegrityError(`SonarQube analysed ${revision}, not the pinned commit ${commit}`);
  return 'VERIFIED';
}

const snapshotDirectory = (dataDir: string, target: string, id: string): string =>
  join(dataDir, 'sonar', target, id);

function pathOf(component: string, projectKey: string): string {
  const prefix = `${projectKey}:`;
  if (!component.startsWith(prefix))
    throw new IntegrityError('A SonarQube component is not part of the project');
  return component.slice(prefix.length);
}

function parse(
  files: Readonly<Record<string, string>>,
  projectKey: string,
): Pick<SonarData, 'issues' | 'measures'> & {
  analysis: z.infer<typeof analysesSchema>['analyses'][number];
} {
  const pages = (kind: string): unknown[] =>
    Object.entries(files)
      .filter(([name]) => name.startsWith(`${kind}-`))
      .map(([, text]) => JSON.parse(text) as unknown);
  const [analysis] = analysesSchema.parse(pages('analyses')[0]).analyses;
  if (!analysis) throw new IntegrityError('SonarQube has no analysis of this project');
  const issuePages = pages('issues').map((page) => issuesSchema.parse(page));
  const measurePages = pages('measures').map((page) => measuresSchema.parse(page));
  const issues = issuePages
    .flatMap((page) => page.issues)
    .map(({ component, line, ...issue }) => ({
      ...issue,
      path: pathOf(component, projectKey),
      line: line ?? null,
    }));
  const components = measurePages.flatMap((page) => page.components);
  if (
    new Set(issues.map((issue) => issue.key)).size !== issuePages[0]?.paging.total ||
    new Set(components.map((item) => item.key)).size !== measurePages[0]?.paging.total
  )
    throw new IntegrityError('SonarQube returned incomplete pages');
  const measures = Object.fromEntries(
    components.map(({ key, measures: values }) => [
      pathOf(key, projectKey),
      Object.fromEntries(values.map(({ metric, value }) => [metric, Number(value ?? 0)])),
    ]),
  );
  return { analysis, issues, measures };
}

/** Fetch every page once, store the raw responses, and freeze them under one hash. */
export async function takeSnapshot(options: {
  dataDir: string;
  target: string;
  projectKey: string;
  commit: string;
  /** Every path in the pinned commit. */
  paths: readonly string[];
  fetch: FetchText;
}): Promise<SonarData> {
  const { dataDir, target, projectKey, commit, paths, fetch } = options;
  const project = encodeURIComponent(projectKey);
  const files: Record<string, string> = {};
  files['analyses-1.json'] = await fetch(
    `${SONAR_API}/project_analyses/search?project=${project}&ps=100`,
  );
  const all = async (kind: string, url: string): Promise<void> => {
    for (let page = 1; ; page++) {
      const text = await fetch(`${SONAR_API}/${url}&ps=${String(PAGE)}&p=${String(page)}`);
      files[`${kind}-${String(page)}.json`] = text;
      const { paging } = z
        .object({ paging: z.object({ total: z.int(), pageSize: z.int().positive() }) })
        .parse(JSON.parse(text));
      if (page * paging.pageSize >= paging.total) return;
    }
  };
  await all('issues', `issues/search?componentKeys=${project}&resolved=false`);
  await all(
    'measures',
    `measures/component_tree?component=${project}&qualifiers=FIL&metricKeys=${METRICS}`,
  );
  const { analysis, issues, measures } = parse(files, projectKey);
  const known = new Set(paths);
  const reported = [...issues.map((issue) => issue.path), ...Object.keys(measures)];
  const hashes = Object.fromEntries(
    Object.entries(files).map(([name, text]) => [name, hash(text)]),
  );
  const day = analysis.date.replace(/\D/g, '').slice(0, 14);
  const id = `${target}-${day}-${hash(JSON.stringify(hashes)).slice(0, 12)}`;
  const snapshot: Snapshot = {
    version: 1,
    id,
    target,
    projectKey,
    fetchedAt: new Date().toISOString(),
    commit,
    analysis: { key: analysis.key, date: analysis.date, revision: analysis.revision ?? null },
    binding: bindingOf(analysis.revision, commit),
    files: hashes,
    counts: {
      issues: issues.length,
      measuredFiles: Object.keys(measures).length,
      ncloc: Object.values(measures).reduce((sum, item) => sum + (item['ncloc'] ?? 0), 0),
    },
    unmatched: [...new Set(reported.filter((path) => !known.has(path)))].sort(byCodeUnit),
  };
  const directory = snapshotDirectory(dataDir, target, id);
  // The same responses give the same ID, and the first copy stays the frozen one.
  if (!existsSync(join(directory, 'snapshot.json'))) {
    for (const [name, text] of Object.entries(files)) atomicWrite(join(directory, name), text);
    atomicWrite(join(directory, 'snapshot.json'), `${JSON.stringify(snapshot, null, 2)}\n`);
  }
  const sha256 = hash(readText(join(directory, 'snapshot.json')));
  return loadSnapshot(
    dataDir,
    { mode: 'snapshot', target, projectKey, snapshotId: id, sha256 },
    commit,
  );
}

/** Read a frozen snapshot, after checking every hash and the revision again. */
export function loadSnapshot(dataDir: string, mode: SnapshotMode, commit: string): SonarData {
  const directory = snapshotDirectory(dataDir, mode.target, mode.snapshotId);
  const path = join(directory, 'snapshot.json');
  if (!existsSync(path))
    throw new IntegrityError(`SonarQube snapshot ${mode.snapshotId} is missing`);
  const text = readText(path);
  if (hash(text) !== mode.sha256) throw new IntegrityError('SonarQube snapshot hash mismatch');
  const snapshot = snapshotSchema.parse(JSON.parse(text));
  const files: Record<string, string> = {};
  for (const [name, digest] of Object.entries(snapshot.files)) {
    const raw = readText(join(directory, name));
    if (hash(raw) !== digest) throw new IntegrityError(`SonarQube response hash mismatch: ${name}`);
    files[name] = raw;
  }
  const { analysis, issues, measures } = parse(files, mode.projectKey);
  if (
    snapshot.id !== mode.snapshotId ||
    snapshot.target !== mode.target ||
    snapshot.projectKey !== mode.projectKey ||
    snapshot.commit !== commit ||
    snapshot.binding !== bindingOf(analysis.revision, commit)
  )
    throw new IntegrityError('SonarQube snapshot identity mismatch');
  return { snapshot, sha256: mode.sha256, issues, measures };
}

export function describeSnapshot({ snapshot, sha256 }: SonarData): string {
  const { id, binding, analysis, counts, unmatched } = snapshot;
  return `snapshot ${id} (sha256 ${sha256}), binding ${binding}, analysis ${analysis.date} of ${analysis.revision ?? 'no revision'}, ${String(counts.issues)} unresolved issues, ${String(unmatched.length)} unmatched paths`;
}

/** Copy a frozen snapshot into another data directory, verified on both sides. */
export function copySnapshot(
  mode: SnapshotMode,
  commit: string,
  from: string,
  to: string,
): SonarData {
  const { snapshot } = loadSnapshot(from, mode, commit);
  const source = snapshotDirectory(from, mode.target, mode.snapshotId);
  const destination = snapshotDirectory(to, mode.target, mode.snapshotId);
  mkdirSync(destination, { recursive: true, mode: 0o700 });
  for (const name of [...Object.keys(snapshot.files), 'snapshot.json'])
    copyFileSync(join(source, name), join(destination, name));
  return loadSnapshot(to, mode, commit);
}
