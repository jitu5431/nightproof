import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { basename, join, relative } from 'node:path';
import { z } from 'zod';
import { readJson, writeJson } from '../evidence/files.js';
import { byCodeUnit } from './checkout.js';

const activeSchema = z.object({
  name: z.string(),
  mutantId: z.string().nullable(),
  evidencePath: z.string(),
  startedAt: z.iso.datetime(),
});
const activePath = (directory: string): string => join(directory, 'active-case.json');

/** Run one case with a durable note of what it is, for a process that never returns. */
export async function noted<T>(
  directory: string,
  active: Omit<z.infer<typeof activeSchema>, 'startedAt'>,
  operation: () => Promise<T>,
): Promise<T> {
  writeJson(activePath(directory), { ...active, startedAt: new Date().toISOString() });
  const result = await operation();
  rmSync(activePath(directory), { force: true });
  return result;
}

/** Like the strict digest, but it also describes what a killed test may have left behind. */
function describeTree(root: string, prefix = ''): Record<string, string> {
  const result: Record<string, string> = {};
  const names = readdirSync(join(root, prefix)).sort(byCodeUnit);
  for (const name of names) {
    const path = prefix ? `${prefix}/${name}` : name;
    const stat = lstatSync(join(root, path));
    if (stat.isDirectory()) Object.assign(result, describeTree(root, path));
    else if (stat.isFile())
      result[path] = createHash('sha256')
        .update(readFileSync(join(root, path)))
        .digest('hex');
    else result[path] = 'not a regular file';
  }
  return result;
}

export interface Interruption {
  mutantId: string | null;
  case: string;
  /** Relative to the run's directory. */
  evidence: string;
}

/** Keep the evidence of an unfinished case, then remove its copy. The rerun uses a fresh one. */
export function preserveInterrupted(directory: string): Interruption | null {
  const work = join(directory, 'work');
  const path = activePath(directory);
  const active = existsSync(path) ? readJson(path, activeSchema) : null;
  // Kept by an invocation that was itself killed before it could remove the copy.
  const interruption = active && preserve(directory, active);
  rmSync(path, { force: true });
  rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  return interruption;
}

function preserve(directory: string, active: z.infer<typeof activeSchema>): Interruption {
  const { mutantId, name, evidencePath } = active;
  const parent = mutantId === null ? directory : join(directory, 'experiments', mutantId);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const number = readdirSync(parent).filter((item) => item.startsWith('interrupted-')).length + 1;
  const target = join(parent, `interrupted-${String(number)}`);
  mkdirSync(target, { mode: 0o700 });
  const files: string[] = [];
  const keep = (from: string): void => {
    if (!existsSync(from) || !lstatSync(from).isFile()) return;
    copyFileSync(from, join(target, basename(from)));
    files.push(basename(from));
  };
  keep(join(parent, 'mutant.diff'));
  keep(evidencePath.replace(/\.json$/, '.sb'));
  const work = join(directory, 'work');
  const copies = existsSync(work) ? readdirSync(work) : [];
  const copy = copies.find((item) => item.startsWith(`${name}-`));
  let tree: Record<string, string> = {};
  if (copy !== undefined) {
    const root = join(work, copy);
    tree = describeTree(root);
    for (const item of readdirSync(root))
      if (item.startsWith('report.json')) keep(join(root, item));
  }
  writeJson(join(target, 'interrupted.json'), {
    ...active,
    preservedAt: new Date().toISOString(),
    copy: copy ?? null,
    files,
    tree,
  });
  return { mutantId, case: name, evidence: relative(directory, target) };
}
