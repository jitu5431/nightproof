import { spawnSync } from 'node:child_process';
import { z } from 'zod';
import { SANDBOX_EXEC } from '../execution/sandbox.js';
import { TARGET_DRIVER } from '../target/cases.js';
import { UncertainOrphanError } from './integrity.js';

export const identitySchema = z.object({
  pid: z.int().positive(),
  /** As `ps` prints it, in UTC. Empty when it could not be read, which never matches. */
  startedAt: z.string(),
  command: z.string(),
});
export type Identity = z.infer<typeof identitySchema>;

/** A process group leader that NightProof started, and the command lines it may show. */
export const ownedSchema = identitySchema.extend({
  role: z.enum(['campaign', 'generation', 'helper']),
  /** The command line after `sandbox-exec` replaced itself with the target interpreter. */
  afterExec: z.string().nullable(),
});
export type OwnedProcess = z.infer<typeof ownedSchema>;

export interface ProcessRow extends Identity {
  ppid: number;
  pgid: number;
}
/** Throws when process information cannot be read. */
export type ProcessTable = () => ProcessRow[];

const ROW = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+ +\S+ +\d+ +[\d:]+ +\d{4})\s?(.*)$/;

const SYSTEM_PS = { path: '/bin/ps', env: { LC_ALL: 'C', TZ: 'UTC', PATH: '/usr/bin:/bin' } };
let reader: { path: string; env: NodeJS.ProcessEnv } = SYSTEM_PS;
/** Test hook for a surrounding sandbox that refuses the system's `ps`. */
export function useProcessReader(path: string, env: NodeJS.ProcessEnv): void {
  reader = { path, env };
}

function ps(selection: string[]): ProcessRow[] {
  const result = spawnSync(
    reader.path,
    ['-ww', ...selection, '-o', 'pid=,ppid=,pgid=,stat=,lstart=,command='],
    {
      encoding: 'utf8',
      env: reader.env,
      timeout: 5000,
      maxBuffer: 16 * 1024 * 1024,
    },
  );
  // ps exits 1 without output when a selected process is gone.
  if (result.error || (result.status !== 0 && result.stderr !== ''))
    throw new Error('Process information cannot be read');
  return result.stdout.split('\n').flatMap((line) => {
    const [, pid, ppid, pgid, stat, startedAt, command] = ROW.exec(line) ?? [];
    // A zombie has exited and only waits to be reaped.
    if (pid === undefined || stat?.startsWith('Z')) return [];
    return [
      {
        pid: Number(pid),
        ppid: Number(ppid),
        pgid: Number(pgid),
        startedAt: startedAt?.replace(/ +/g, ' ') ?? '',
        command: command?.trim() ?? '',
      },
    ];
  });
}
export const readProcesses: ProcessTable = () => ps(['-ax']);
export function readProcess(pid: number): ProcessRow | undefined {
  return ps(['-p', String(pid)]).find((row) => row.pid === pid);
}
export function ownIdentity(): Identity {
  const row = readProcess(process.pid);
  if (!row) throw new Error('Process information cannot be read');
  return { pid: row.pid, startedAt: row.startedAt, command: row.command };
}

/** Linux derives start times from clock ticks, so repeated readings may differ by a second. */
export function sameStart(left: string, right: string): boolean {
  if (left === '' || right === '') return false;
  if (left === right) return true;
  const difference = Math.abs(Date.parse(`${left} UTC`) - Date.parse(`${right} UTC`));
  return process.platform === 'linux' && difference <= 1000;
}

/** Dead means gone, or the pid now belongs to a process that started at another time. */
export function isAlive(identity: Identity, rows: readonly ProcessRow[]): boolean {
  const row = rows.find((item) => item.pid === identity.pid);
  if (!row) return false;
  // An unreadable recorded start time cannot prove that the process is another one.
  return identity.startedAt === '' || sameStart(row.startedAt, identity.startedAt);
}

function isLeader(row: ProcessRow, owned: OwnedProcess): boolean {
  return (
    row.pid === owned.pid &&
    sameStart(row.startedAt, owned.startedAt) &&
    (row.command === owned.command || row.command === owned.afterExec)
  );
}

/** The NightProof target driver, or its sandbox wrapper with a profile of this campaign. */
export function isTargetProcess(command: string, profilePrefixes: readonly string[]): boolean {
  const [interpreter = '', rest] = command.split(` ${TARGET_DRIVER} `);
  if (rest !== undefined && /\/python[\d.]*$/.test(interpreter)) return true;
  return profilePrefixes.some((prefix) => command.startsWith(`${SANDBOX_EXEC} -f ${prefix}`));
}
const isCaffeinate = (row: ProcessRow): boolean => row.command.startsWith('/usr/bin/caffeinate ');

export interface OrphanOptions {
  /** Where this campaign, and nothing else, writes its sandbox profiles. */
  profilePrefixes: readonly string[];
  owned: readonly OwnedProcess[];
  table: ProcessTable;
  log: (kind: string, fields: Record<string, unknown>) => void;
  /** How long owned processes get to stop by themselves. */
  selfExitMs: number;
  /** Tirion ends itself after its own time limit and is never signalled. */
  generationExitMs: number;
  graceMs: number;
}
const sleep = (ms: number): Promise<void> =>
  new Promise((done) => {
    setTimeout(done, ms);
  });

/**
 * Make sure nothing a dead owner started is still running. Only processes whose ownership is
 * proven are signalled; any doubt refuses, and then nothing at all is signalled.
 */
export async function endOwnedOrphans(options: OrphanOptions): Promise<void> {
  const { profilePrefixes, owned, log } = options;
  const uncertain = (reason: string): UncertainOrphanError =>
    new UncertainOrphanError(`uncertain-orphan: ${reason}; no process was signalled`);
  const read = (): ProcessRow[] => {
    try {
      return options.table();
    } catch {
      throw uncertain('process information cannot be read');
    }
  };
  const groups = (rows: readonly ProcessRow[]) =>
    owned
      .map((leader) => ({ leader, members: rows.filter((row) => row.pgid === leader.pid) }))
      .filter(({ members }) => members.length > 0);
  const waitForExit = async (limitMs: (rows: ProcessRow[]) => number): Promise<ProcessRow[]> => {
    const started = Date.now();
    for (;;) {
      const rows = read();
      if (groups(rows).length === 0 || Date.now() - started >= limitMs(rows)) return rows;
      await sleep(200);
    }
  };
  /** Every process that may be signalled, group leaders last, or a refusal. */
  const verified = (rows: readonly ProcessRow[]): ProcessRow[] => {
    const stray = rows.find(
      (row) =>
        row.ppid === 1 &&
        isTargetProcess(row.command, profilePrefixes) &&
        !owned.some((item) => item.pid === row.pgid),
    );
    if (stray) throw uncertain(`unrecorded target process ${String(stray.pid)}`);
    return groups(rows).flatMap(({ leader, members }) => {
      const first = members.find((row) => isLeader(row, leader));
      if (!first)
        throw uncertain(`the leader of process group ${String(leader.pid)} is not verifiable`);
      const allowed = members.filter(
        (row) =>
          isTargetProcess(row.command, profilePrefixes) ||
          (leader.role === 'campaign' && row === first),
      );
      const other = members.find((row) => !allowed.includes(row) && !isCaffeinate(row));
      if (other) throw uncertain(`process ${String(other.pid)} is not a target process`);
      return [...allowed.filter((row) => row !== first), ...allowed.filter((row) => row === first)];
    });
  };
  const signal = (name: 'SIGTERM' | 'SIGKILL'): void => {
    for (const { pid, command } of verified(read())) {
      log('orphan-signalled', { pid, signal: name, command });
      try {
        process.kill(pid, name);
      } catch {
        // It exited between the check and the signal.
      }
    }
  };

  let rows = await waitForExit((current) =>
    groups(current).some(({ leader }) => leader.role === 'generation')
      ? options.generationExitMs
      : options.selfExitMs,
  );
  if (verified(rows).length === 0 && groups(rows).length === 0) return;
  signal('SIGTERM');
  rows = await waitForExit(() => options.graceMs);
  if (groups(rows).length === 0) return;
  signal('SIGKILL');
  rows = await waitForExit(() => options.graceMs);
  if (groups(rows).length > 0) throw uncertain('an owned process did not end');
}
