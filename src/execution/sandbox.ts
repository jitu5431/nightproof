import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { PROJECT_ROOT } from '../experiment/python.js';

export const SANDBOX_EXEC = '/usr/bin/sandbox-exec';
export const SANDBOX_VERSION = 'sandbox-exec-v2';

/** How target code is confined. There is deliberately no option that turns it off. */
export interface SandboxPolicy {
  wrapper: string;
  /** Never readable, even if a broader rule would allow it. */
  sensitive: readonly string[];
  /** Extra rules, used only to prove that a profile that fails to load stops the run. */
  extraRules?: string;
}

export function defaultSandbox(dataDir: string): SandboxPolicy {
  const home = homedir();
  return {
    wrapper: SANDBOX_EXEC,
    sensitive: [
      ...['.ssh', '.aws', '.config', '.tirion', '.claude', '.gitconfig', '.netrc'].map((name) =>
        join(home, name),
      ),
      join(home, 'Library/Keychains'),
      join(PROJECT_ROOT, '.env'),
      ...['', '-wal', '-shm', '-journal'].map((suffix) => join(dataDir, `state.sqlite${suffix}`)),
    ],
  };
}

function quoted(path: string): string {
  if (/[\0\n\r]/.test(path)) throw new Error('Unsupported path in a sandbox profile');
  return `"${path.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"`;
}
function rule(action: string, filter: string, paths: readonly string[]): string {
  return `(${action}\n${paths.map((path) => `  (${filter} ${quoted(path)})`).join('\n')})`;
}
function ancestors(path: string): string[] {
  const parent = dirname(path);
  return parent === path ? [path] : [parent, ...ancestors(parent)];
}

/** Every symbolic link passed while resolving a path, in files and directories alike. */
export function linksOnPath(path: string): string[] {
  const links: string[] = [];
  let current = resolve(path);
  for (;;) {
    const link = [...ancestors(current).reverse(), current].find((item) =>
      lstatSync(item).isSymbolicLink(),
    );
    if (link === undefined) return links;
    if (links.includes(link)) throw new Error('Circular interpreter link');
    links.push(link);
    current = resolve(dirname(link), readlinkSync(link), relative(link, current));
  }
}

export interface SandboxPaths {
  /** The disposable copy: the only writable directory. It also holds the temporary files. */
  copy: string;
  /** The target venv's interpreter, not resolved. */
  python: string;
  /** NightProof's own driver directory. */
  driver: string;
}

/**
 * A deny-default profile. Later rules win, so the network, writes and sensitive paths are
 * denied after Apple's base profile, which only provides what any process needs to start.
 */
export function sandboxProfile(policy: SandboxPolicy, paths: SandboxPaths): string {
  const copy = realpathSync(paths.copy);
  const venv = resolve(paths.python, '../..');
  const python = resolve(realpathSync(paths.python), '../..');
  const driver = realpathSync(paths.driver);
  const readable = [...new Set([copy, venv, realpathSync(venv), python, driver])];
  // A virtual environment reaches its interpreter through links outside every readable directory.
  const links = linksOnPath(paths.python);
  const resolvable = [...new Set([...[...readable, ...links].flatMap(ancestors), ...links])];
  return [
    '(version 1)',
    '(deny default)',
    '(import "system.sb")',
    '(allow process-fork)',
    '(allow signal (target self))',
    '(allow sysctl-read)',
    rule('allow process-exec*', 'subpath', [venv, realpathSync(venv), python]),
    rule('allow file-read* file-map-executable', 'subpath', readable),
    // Names and types only, which resolving a path needs. Listing these stays denied.
    rule('allow file-read-metadata', 'literal', resolvable),
    '(deny network*)',
    '(deny file-write*)',
    rule('allow file-write*', 'subpath', [copy]),
    '(allow file-write-data (literal "/dev/null"))',
    rule('deny file-read* file-write*', 'subpath', policy.sensitive),
    ...(policy.extraRules === undefined ? [] : [policy.extraRules]),
    '',
  ].join('\n');
}
