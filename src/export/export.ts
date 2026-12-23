import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { canonicalPath, hash, writeJson } from '../evidence/files.js';
import { byCodeUnit } from '../target/checkout.js';
import { cleanText, pseudonym, RULES, sessionsIn, type PrivateMapping } from './clean.js';
import { selectFiles, type Selected } from './select.js';

export const MANIFEST = 'MANIFEST.json';
export const SANITISATION = 'SANITISATION.md';
export const NOTICE = 'NOTICE.md';
/** Written after the export, by the local reversibility check. */
export const REVERSIBILITY = 'REVERSIBILITY.json';
/** Precautionary limits of this project, not rules of the event. */
const LIMITS = { total: 60e6, file: 50e6 };

const counts = z.record(z.string(), z.int());
export const manifestSchema = z.object({
  version: z.literal(1),
  campaign: z.string(),
  rules: z.record(z.string(), z.string()),
  totals: z.object({
    files: z.int(),
    bytes: z.int(),
    changedFiles: z.int(),
    substitutions: counts,
    bytesByCategory: counts,
    notExported: z.int(),
  }),
  files: z.array(
    z.object({
      path: z.string(),
      source: z.string(),
      category: z.string(),
      bytes: z.int(),
      originalSha256: z.string(),
      exportedSha256: z.string(),
      rules: counts,
    }),
  ),
  /** Original hashes of stored files that are not published here. */
  notExported: z.record(z.string(), z.string()),
  /** Copies, databases and locks, which are neither published nor listed. */
  transientEntries: counts,
});
export type Manifest = z.infer<typeof manifestSchema>;

export interface ExportOptions {
  campaign: string;
  from: string;
  to: string;
  home: string;
  /** Where the values that undo the cleaning are kept. Never inside the export. */
  privateDir: string;
  replace: boolean;
  limits?: typeof LIMITS;
}

export const mappingPath = (privateDir: string, campaign: string): string =>
  join(privateDir, `mapping-${campaign}.json`);

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}
/** Text only: bytes that are not UTF-8 could not be cleaned safely. */
function readSource(path: string): string {
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(readFileSync(path));
}
const lines = (text: string): number => text.split('\n').length;

function assertStillValid(file: Selected, before: string, after: string): void {
  if (lines(before) !== lines(after)) throw new Error(`Cleaning changed the lines of ${file.path}`);
  if (file.path.endsWith('.json')) JSON.parse(after);
  if (file.path.endsWith('.jsonl'))
    for (const line of after.split('\n')) if (line !== '') JSON.parse(line);
}

/** Copy the selected evidence, cleaned and reproducibly. The source is only ever read. */
export function exportEvidence(options: ExportOptions): Manifest {
  const { campaign, home, replace, limits = LIMITS } = options;
  const from = canonicalPath(options.from);
  const to = canonicalPath(options.to);
  const privateDir = canonicalPath(options.privateDir);
  const inside = (child: string, parent: string): boolean => `${child}/`.startsWith(`${parent}/`);
  if (inside(to, from) || inside(from, to)) throw new Error('The export may not touch its source');
  if (inside(privateDir, to)) throw new Error('Private values may not be inside the export');
  if (existsSync(to) && !replace) throw new Error('The export exists; use --replace to redo it');

  const selection = selectFiles(from, campaign);
  const texts = selection.files.map((file) => readSource(join(from, file.source)));
  const sessions = new Map<string, string>();
  for (const id of texts.flatMap(sessionsIn))
    if (!sessions.has(id)) sessions.set(id, pseudonym(sessions.size));
  const mapping: PrivateMapping = {
    sessions: Object.fromEntries([...sessions].map(([id, name]) => [name, id])),
    tildes: {},
  };

  const substitutions: Record<string, number> = {};
  const bytesByCategory: Record<string, number> = {};
  const outputs: { path: string; text: string }[] = [];
  const files = selection.files.map((file, index): Manifest['files'][number] => {
    const original = texts[index] ?? '';
    const { text, rules, tildes } = cleanText(original, home, sessions);
    assertStillValid(file, original, text);
    if (/[eo]/.test(tildes) && /[eh]/.test(tildes)) mapping.tildes[file.path] = tildes;
    for (const [rule, count] of Object.entries(rules))
      substitutions[rule] = (substitutions[rule] ?? 0) + count;
    const bytes = Buffer.byteLength(text);
    bytesByCategory[file.category] = (bytesByCategory[file.category] ?? 0) + bytes;
    outputs.push({ path: file.path, text });
    return {
      path: file.path,
      source: file.source,
      category: file.category,
      bytes,
      originalSha256: hash(original),
      exportedSha256: hash(text),
      rules,
    };
  });
  const manifest: Manifest = {
    version: 1,
    campaign,
    rules: RULES,
    totals: {
      files: files.length,
      bytes: files.reduce((sum, file) => sum + file.bytes, 0),
      changedFiles: files.filter((file) => Object.keys(file.rules).length > 0).length,
      substitutions: sorted(substitutions),
      bytesByCategory: sorted(bytesByCategory),
      notExported: selection.excluded.length,
    },
    files,
    notExported: Object.fromEntries(
      selection.excluded.map((path) => [path, sha256(join(from, path))]),
    ),
    transientEntries: sorted(selection.transient),
  };
  outputs.push(
    { path: MANIFEST, text: `${JSON.stringify(manifest, null, 1)}\n` },
    { path: SANITISATION, text: sanitisationText(manifest) },
    { path: NOTICE, text: noticeText(files.filter((file) => file.category === 'licence')) },
  );
  const sizes = outputs.map((item) => Buffer.byteLength(item.text));
  if (sizes.reduce((sum, size) => sum + size, 0) > limits.total || Math.max(...sizes) > limits.file)
    throw new Error(
      `The export is larger than the precautionary limit; bytes by category: ${JSON.stringify(manifest.totals.bytesByCategory)}`,
    );

  const partial = `${to}.partial`;
  rmSync(partial, { recursive: true, force: true });
  for (const { path, text } of outputs) {
    mkdirSync(dirname(join(partial, path)), { recursive: true });
    writeFileSync(join(partial, path), text);
  }
  writeJson(mappingPath(privateDir, campaign), mapping);
  rmSync(to, { recursive: true, force: true });
  renameSync(partial, to);
  return manifest;
}

function sorted(values: Record<string, number>): Record<string, number> {
  return Object.fromEntries(Object.entries(values).sort(([a], [b]) => byCodeUnit(a, b)));
}

function sanitisationText({ campaign, rules, totals, files }: Manifest): string {
  const changed = files.filter((file) => Object.keys(file.rules).length > 0);
  return [
    `# How the evidence of ${campaign} was cleaned`,
    '',
    'The original files were only read, never changed. Two exact substitutions were applied to the',
    'exported copies. Numbers, timestamps, hashes, process IDs, and mutant, experiment and call IDs',
    'are untouched, and every file keeps its number of lines.',
    '',
    '| Rule | Meaning | Substitutions |',
    '| --- | --- | --- |',
    ...Object.entries(rules).map(
      ([name, meaning]) => `| ${name} | ${meaning} | ${String(totals.substitutions[name] ?? 0)} |`,
    ),
    '',
    `${String(totals.changedFiles)} of ${String(totals.files)} files were changed. The others are byte-for-byte copies.`,
    `[${MANIFEST}](${MANIFEST}) gives the original and the exported SHA-256 of every file, and the original`,
    `SHA-256 of ${String(totals.notExported)} stored files that are not published.`,
    '',
    'A profile hash inside a case file is the hash of the original sandbox profile, before cleaning.',
    '',
    'On the machine that made the evidence, every original can be rebuilt from its exported copy and',
    `compared with its original hash. [${REVERSIBILITY}](${REVERSIBILITY}) records when that check passed. The`,
    'replaced values are not published.',
    '',
    '## Changed files',
    '',
    '| File | Substitutions |',
    '| --- | --- |',
    ...changed.map(
      (file) =>
        `| ${file.path} | ${Object.entries(file.rules)
          .map(([name, count]) => `${name}: ${String(count)}`)
          .join('; ')} |`,
    ),
    '',
  ].join('\n');
}

function noticeText(licences: Manifest['files']): string {
  return [
    '# Notice',
    '',
    'The patches, prompts, generated tests, mutation records and test reports in this folder contain',
    'or derive from the source code of the open-source projects below. That material remains under the',
    "licence of its project, whose text is included unchanged. NightProof's own licence does not",
    'replace it.',
    '',
    ...licences.map(({ path }) => {
      const target = path.slice(path.indexOf('.') + 1);
      return `- ${target}: [${path}](${path})`;
    }),
    '',
  ].join('\n');
}
