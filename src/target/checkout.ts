import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { testEnvironment } from '../execution/environment.js';
import { commandSucceeded, runCommand, type CommandResult } from '../execution/process.js';
import type { TargetConfig } from './config.js';
import type { TargetEnvironment } from './contracts.js';

export type TreeDigest = Record<string, string>;

/** Ordering that does not depend on the machine's locale. */
export function byCodeUnit(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/** SHA-256 of every file. Links and special files are refused rather than followed. */
export function digestTree(root: string, prefix = ''): TreeDigest {
  const result: TreeDigest = {};
  const entries = readdirSync(join(root, prefix), { withFileTypes: true });
  for (const entry of entries.sort((a, b) => byCodeUnit(a.name, b.name))) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) Object.assign(result, digestTree(root, path));
    else if (entry.isFile())
      result[path] = createHash('sha256')
        .update(readFileSync(join(root, path)))
        .digest('hex');
    else throw new Error('Target copies may contain only regular files');
  }
  return result;
}

export function sameTree(left: TreeDigest, right: TreeDigest): boolean {
  return (
    Object.keys(left).length === Object.keys(right).length &&
    Object.entries(left).every(([path, digest]) => right[path] === digest)
  );
}

/**
 * Problems from `pip check`, except a dependency on the target itself: the copy under test
 * supplies that, and an installed one could hide a mutant.
 */
export function dependencyProblems(output: string, distribution: string): string[] {
  const supplied = ` requires ${distribution}, which is not installed.`;
  return output
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.endsWith(supplied) && line !== NO_PROBLEMS);
}
const NO_PROBLEMS = 'No broken requirements found.';

/** A bare, NightProof-managed clone. Only its committed objects are ever read. */
export class PinnedTarget {
  readonly repository: string;
  readonly venv: string;
  readonly python: string;

  constructor(
    readonly config: TargetConfig,
    dataDir: string,
    python?: string,
  ) {
    const directory = join(dataDir, 'targets', config.id);
    this.repository = join(directory, 'repo.git');
    this.venv = join(directory, 'venv');
    this.python = python ?? join(this.venv, 'bin/python');
  }

  private get distribution(): string {
    return this.config.distribution ?? this.config.package;
  }

  private async execute(
    command: string,
    args: string[],
    options: { timeoutMs?: number; path?: string } = {},
  ): Promise<CommandResult> {
    const home = mkdtempSync(join(tmpdir(), 'nightproof-target-'));
    try {
      return await runCommand({
        command,
        args,
        cwd: home,
        env: {
          ...testEnvironment(home),
          GIT_TERMINAL_PROMPT: '0',
          ...(options.path === undefined ? {} : { PATH: options.path }),
        },
        timeoutMs: options.timeoutMs ?? 60000,
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }

  private async command(
    command: string,
    args: string[],
    options: { timeoutMs?: number; path?: string } = {},
  ): Promise<string> {
    const result = await this.execute(command, args, options);
    if (!commandSucceeded(result))
      throw new Error(
        `Command failed (exit ${String(result.exitCode)}): ${result.command.join(' ')}\n${result.stderr.slice(-2000)}`,
      );
    return result.stdout;
  }

  private git(...args: string[]): Promise<string> {
    return this.command('git', [`--git-dir=${this.repository}`, ...args]);
  }

  /** Clone and install only what is missing. */
  async setup(path: string): Promise<TargetEnvironment> {
    const network = { path, timeoutMs: 600000 };
    if (!existsSync(this.repository)) {
      mkdirSync(dirname(this.repository), { recursive: true, mode: 0o700 });
      await this.command(
        'git',
        ['clone', '--bare', '--quiet', this.config.repository, this.repository],
        network,
      );
    }
    await this.verify();
    if (!existsSync(this.python))
      await this.command(`python${this.config.python}`, ['-m', 'venv', this.venv], network);
    const pip = ['-m', 'pip', '--disable-pip-version-check'];
    await this.command(
      this.python,
      [...pip, 'install', '-q', '--no-deps', ...this.config.requirements],
      network,
    );
    const check = await this.execute(this.python, [...pip, 'check'], network);
    const problems = dependencyProblems(check.stdout, this.distribution);
    if (problems.length > 0) throw new Error(`Unmet requirements: ${problems.join(' ')}`);
    return this.environment();
  }

  /** Every path in the pinned commit. */
  async paths(): Promise<string[]> {
    await this.verify();
    const list = await this.git('ls-tree', '-r', '-z', '--name-only', this.config.commit);
    return list.split('\0').filter((path) => path !== '');
  }

  async verify(): Promise<void> {
    const { commit } = this.config;
    const actual = await this.git('rev-parse', '--verify', `${commit}^{commit}`);
    if (actual.trim() !== commit) throw new Error('Pinned target commit mismatch');
  }

  async environment(): Promise<TargetEnvironment> {
    const python = (await this.command(this.python, ['--version'])).trim();
    if (!python.startsWith(`Python ${this.config.python}.`))
      throw new Error(`The target needs Python ${this.config.python}`);
    const freeze = ['-m', 'pip', '--disable-pip-version-check', 'freeze'];
    const packages = (await this.command(this.python, freeze)).trim().split('\n');
    const installed = packages.map((item) => item.toLowerCase().replaceAll('_', '-'));
    if (installed.some((item) => item.split(/==| @ /)[0] === this.distribution))
      throw new Error('The target must not be installed in its own test environment');
    return { python, packages, platform: `${process.platform}/${process.arch}` };
  }

  /** Verify the pin and licence, and write a fresh copy of the included files. */
  async export(directory: string): Promise<TreeDigest> {
    await this.verify();
    const { commit, include, licence } = this.config;
    const archive = `${directory}.tar`;
    try {
      await this.git('archive', '--format=tar', `--output=${archive}`, commit, '--', ...include);
      await this.command('tar', ['-xf', archive, '-C', directory]);
    } finally {
      rmSync(archive, { force: true });
    }
    const tree = digestTree(directory);
    if (tree[licence.file] !== licence.sha256) throw new Error('Target licence hash mismatch');
    return tree;
  }
}
