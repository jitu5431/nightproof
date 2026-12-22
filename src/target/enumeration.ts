import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { hash, readText } from '../evidence/files.js';
import { targetJson } from './cases.js';
import { byCodeUnit, type PinnedTarget, type TreeDigest } from './checkout.js';
import { testConfigurationHash, type TargetConfig } from './config.js';
import { enumerationSchema, type Mutant } from './contracts.js';
import type { Enumeration } from './hooks.js';

export function mutantId(
  commit: string,
  file: string,
  mutation: Pick<Mutant, 'kind' | 'line' | 'column' | 'original' | 'replacement'>,
  testConfiguration: string,
): string {
  const { kind, line, column, original, replacement } = mutation;
  const identity = [commit, file, line, column, kind, original, replacement, testConfiguration];
  return `m-${hash(JSON.stringify(identity)).slice(0, 24)}`;
}

function isExcluded(config: TargetConfig, file: string): boolean {
  return (
    file.endsWith('.py') &&
    config.excludedModules.some(({ path }) => file === path || file.startsWith(`${path}/`))
  );
}

/** The pinned text of every module, test file, excluded module and the licence. */
export async function pinnedSources(
  target: PinnedTarget,
  workDirectory: string,
): Promise<{ tree: TreeDigest; sources: Record<string, string> }> {
  const { config } = target;
  mkdirSync(workDirectory, { recursive: true, mode: 0o700 });
  const copy = mkdtempSync(join(workDirectory, 'clean-'));
  try {
    const tree = await target.export(copy);
    const excluded = Object.keys(tree).filter((file) => isExcluded(config, file));
    const files = [...config.modules, ...config.tests, config.licence.file, ...excluded];
    const sources = Object.fromEntries(files.map((file) => [file, readText(join(copy, file))]));
    return { tree, sources };
  } finally {
    rmSync(copy, { recursive: true, force: true });
  }
}

export async function enumerateMutants(
  config: TargetConfig,
  pinned: Record<string, string>,
): Promise<Enumeration> {
  const testHash = testConfigurationHash(config);
  const all: Mutant[] = [];
  const rejected: Enumeration['rejected'] = [];
  const sources = Object.entries(pinned);
  const excluded = sources.filter(([file]) => isExcluded(config, file)).map(([, text]) => text);
  // The configuration's order is not used, so enumeration order depends on paths alone.
  for (const file of [...config.modules].sort(byCodeUnit)) {
    const included = sources
      .filter(([other]) => other !== file && other.endsWith('.py') && !isExcluded(config, other))
      .map(([, text]) => text);
    const source = pinned[file];
    if (source === undefined) throw new Error(`Not an included target file: ${file}`);
    const found = await targetJson('enumerate', { source, included, excluded }, enumerationSchema);
    rejected.push(...found.rejected.map((item) => ({ ...item, file })));
    for (const item of found.candidates)
      all.push({ ...item, file, rule: null, id: mutantId(config.commit, file, item, testHash) });
  }
  return { all, rejected };
}
