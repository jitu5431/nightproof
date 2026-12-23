import { existsSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import { liveProbes } from '../campaign/preflight.js';
import { parseConfig } from '../config.js';
import { assertRunId, canonicalPath, readJson, writeJson } from '../evidence/files.js';
import { checkExport, checkReversible, expectedSchema } from './check.js';
import { exportEvidence, REVERSIBILITY } from './export.js';
import { scanFolder, type LocalValues } from './scan.js';

export const EVIDENCE_USAGE = [
  '  evidence export <campaign> --from DIR --to DIR [--replace]',
  '                                                  copy cleaned evidence out of a data directory',
  '  evidence check <folder>                         recompute every published fact from its files',
  '  evidence restore-check <folder>                 on the original machine: undo the cleaning',
  '  evidence scan <folder>                          look for secrets and private values',
].join('\n');

export interface EvidenceOptions {
  from?: string | undefined;
  to?: string | undefined;
  replace: boolean;
}
type Run = (command: string, args: string[]) => Promise<string>;

/** Private values of this machine and user, read when they are needed. */
async function localValues(env: NodeJS.ProcessEnv, run: Run): Promise<LocalValues> {
  const email = await run('git', ['config', 'user.email']).catch(() => '');
  const more = (env['NIGHTPROOF_PRIVATE_EMAILS'] ?? '').split(',');
  return {
    home: homedir(),
    username: userInfo().username,
    emails: [email, ...more].map((item) => item.trim()).filter((item) => item !== ''),
  };
}

/** Null when the arguments are not an evidence command. No command here calls a model. */
export async function evidenceCommand(
  [action, subject, ...rest]: readonly (string | undefined)[],
  { from, to, replace }: EvidenceOptions,
  env: NodeJS.ProcessEnv,
  run: Run = liveProbes.run,
): Promise<string | null> {
  if (!action || !subject || rest.length > 0) return null;
  const print = (value: unknown): string => JSON.stringify(value, null, 2);
  const privateDir = join(canonicalPath(parseConfig(env).dataDir), 'audit', 'step6a');
  if (action === 'export') {
    if (from === undefined || to === undefined) return null;
    assertRunId(subject);
    const options = { campaign: subject, from, to, home: homedir(), privateDir, replace };
    return print(exportEvidence(options).totals);
  }
  if (from !== undefined || to !== undefined || replace) return null;
  const folder = resolve(subject);
  if (action === 'check') {
    const path = `${folder}.facts.json`;
    const report = checkExport(folder, existsSync(path) ? readJson(path, expectedSchema) : null);
    if (!report.passed) process.exitCode = 1;
    return print(report);
  }
  if (action === 'restore-check') {
    // The record names the code that checked, so that code must be committed.
    if ((await run('git', ['status', '--porcelain', '--', 'src'])) !== '')
      throw new Error('Commit the checker before recording its result');
    const checkerCommit = await run('git', ['rev-parse', 'HEAD']);
    const { files, restored, failed } = checkReversible(folder, homedir(), privateDir);
    const passed = failed.length === 0;
    const checkedOn = new Date().toISOString().slice(0, 10);
    if (passed)
      writeJson(join(folder, REVERSIBILITY), { passed, files, restored, checkedOn, checkerCommit });
    else process.exitCode = 1;
    return print({ passed, files, restored, failed, checkedOn, checkerCommit });
  }
  if (action !== 'scan') return null;
  const report = scanFolder(folder, await localValues(env, run));
  if (report.findings.length > 0) process.exitCode = 1;
  return print(report);
}
