import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { observeSpawns } from '../execution/process.js';
import { PROJECT_ROOT } from '../experiment/python.js';
import {
  announce,
  campaignClosed,
  campaignDirectory,
  campaignExists,
  createCampaign,
  runCampaign,
  type CampaignSetup,
} from './campaign.js';
import { EventLog, readEvents, type CampaignSummary, type LogEvent } from './events.js';
import { IntegrityError, isIntegrityFailure, UncertainOrphanError } from './integrity.js';
import { acquireLock, HeldLock, type CampaignLock, type LockOptions } from './lock.js';
import type { PreflightReport } from './preflight.js';
import { displayPath } from './queue.js';
import { SpawnTracker } from './spawns.js';

export const EXIT_INTEGRITY = 3;
const EXIT_PARENT_LOST = 75;
export const TOKEN_VARIABLE = 'NIGHTPROOF_LOCK_TOKEN';
export const CAFFEINATE = '/usr/bin/caffeinate';
const HOUR = 3600000;

export interface CampaignRuntime {
  setup: CampaignSetup;
  /** Every check must pass before a campaign is created. */
  preflight: (excludeFrom: readonly string[], log: LogEvent) => Promise<PreflightReport>;
  /** The command that continues the campaign as the supervisor's child. */
  childCommand: readonly string[];
  restarts?: { delayMs: number; perHour: number; total: number };
  lock?: Pick<LockOptions, 'table' | 'waits'>;
}
const RESTARTS = { delayMs: 60000, perHour: 5, total: 10 };

export interface StartOptions {
  start: boolean;
  excludeFrom: readonly string[];
}

function logProcess(runtime: CampaignRuntime, log: EventLog, invokedBy: string, role: string) {
  log.append('process-start', {
    campaignId: runtime.setup.config.id,
    pid: process.pid,
    invokedBy,
    role,
    command: process.argv.join(' '),
    commit: runtime.setup.commit,
    worktree: displayPath(PROJECT_ROOT),
  });
}

function lockOptions(
  { setup, lock }: CampaignRuntime,
  log: EventLog,
  ownerKind: CampaignLock['ownerKind'],
): LockOptions {
  const directory = campaignDirectory(setup);
  return { directory, campaignId: setup.config.id, ownerKind, log: log.append, ...lock };
}

/** Record everything that this process starts, for as long as the operation runs. */
async function tracked<T>(
  directory: string,
  operation: (tracker: SpawnTracker) => Promise<T>,
): Promise<T> {
  const tracker = new SpawnTracker(directory);
  observeSpawns(tracker);
  try {
    return await operation(tracker);
  } finally {
    observeSpawns(null);
  }
}

async function begin(
  runtime: CampaignRuntime,
  log: EventLog,
  { start, excludeFrom }: StartOptions,
): Promise<void> {
  const directory = campaignDirectory(runtime.setup);
  if (start === campaignExists(directory))
    throw new Error(
      start
        ? 'This campaign has already started; continue it without --start'
        : 'No such campaign; start it first',
    );
  if (!start) return;
  await tracked(directory, async () => {
    const report = await runtime.preflight(excludeFrom, log.append);
    if (!report.passed) {
      const failed = report.checks.filter((item) => !item.passed).map((item) => item.check);
      throw new Error(`Preflight refused the start: ${failed.join(', ')}`);
    }
    announce(createCampaign(runtime.setup, excludeFrom), log.append);
  });
}

/** Hold the lock for one operation. After any doubt about orphans the lock stays in place. */
async function withLock<T>(
  runtime: CampaignRuntime,
  log: EventLog,
  ownerKind: CampaignLock['ownerKind'],
  operation: (held: HeldLock) => Promise<T>,
): Promise<T> {
  const held = await acquireLock(lockOptions(runtime, log, ownerKind));
  let uncertain = false;
  try {
    return await operation(held);
  } catch (error) {
    uncertain = error instanceof UncertainOrphanError;
    throw error;
  } finally {
    if (!uncertain) held.release();
  }
}

/** Start or continue a campaign in this process, without a supervisor. */
export async function runManually(
  runtime: CampaignRuntime,
  options: StartOptions,
): Promise<CampaignSummary> {
  const directory = campaignDirectory(runtime.setup);
  const log = new EventLog(directory);
  try {
    logProcess(runtime, log, 'manual', 'owner');
    return await withLock(runtime, log, 'manual', async () => {
      await begin(runtime, log, options);
      return tracked(directory, () => runCampaign(runtime.setup, log.append));
    });
  } finally {
    log.close();
  }
}

/** Continue the campaign as the child of the supervisor whose token was inherited. */
export async function runAsChild(
  runtime: CampaignRuntime,
  token: string,
): Promise<CampaignSummary> {
  const directory = campaignDirectory(runtime.setup);
  const log = new EventLog(directory);
  try {
    logProcess(runtime, log, 'supervisor', 'child');
    const held = new HeldLock(lockOptions(runtime, log, 'supervisor'), token);
    const { pid } = held.read().supervisor;
    if (process.ppid !== pid) throw new IntegrityError('The supervisor is not the parent process');
    held.registerChild();
    return await tracked(directory, async (tracker) => {
      const watch = setInterval(() => {
        if (process.ppid === pid) return;
        log.append('supervisor-lost', { supervisorPid: pid });
        tracker.endAll();
        // At once, so that a case which was just ended is never judged or recorded.
        process.exit(EXIT_PARENT_LOST);
      }, 1000);
      try {
        return await runCampaign(runtime.setup, log.append);
      } finally {
        clearInterval(watch);
      }
    });
  } finally {
    log.close();
  }
}

async function runChild(
  runtime: CampaignRuntime,
  log: EventLog,
  token: string,
): Promise<number | null> {
  const awake = existsSync(CAFFEINATE) ? [CAFFEINATE, '-dimsu'] : [];
  const [command = '', ...args] = [...awake, ...runtime.childCommand];
  const child = spawn(command, args, {
    cwd: PROJECT_ROOT,
    env: { ...process.env, [TOKEN_VARIABLE]: token },
    // Its own process group, which outlives neither a check of its parent nor a takeover.
    detached: true,
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  const exit = once(child, 'exit') as Promise<[number | null, string | null]>;
  log.append('child-started', { pid: child.pid ?? null });
  const [code, signal] = await exit;
  log.append('child-exited', { pid: child.pid ?? null, exitCode: code, signal });
  return code;
}

/** Why another restart is not allowed now, or null. Counted over the whole campaign. */
export function restartRefusal(
  directory: string,
  { perHour, total }: { perHour: number; total: number },
  now = Date.now(),
): string | null {
  const times = readEvents(directory)
    .filter((event) => event.kind === 'restart')
    .map((event) => Date.parse(event.timestamp));
  if (times.length >= total) return `${String(total)} restarts in total`;
  const recent = times.filter((time) => time > now - HOUR).length;
  return recent >= perHour ? `${String(perHour)} restarts within an hour` : null;
}

/** Keep the campaign's child running until it closes. Never prompts. Returns the exit code. */
export async function supervise(runtime: CampaignRuntime, options: StartOptions): Promise<number> {
  const directory = campaignDirectory(runtime.setup);
  const limits = runtime.restarts ?? RESTARTS;
  const log = new EventLog(directory);
  try {
    logProcess(runtime, log, 'supervisor', 'supervisor');
    return await withLock(runtime, log, 'supervisor', async (held) => {
      await begin(runtime, log, options);
      for (;;) {
        if (campaignClosed(directory)) return 0;
        const code = await runChild(runtime, log, held.token);
        if (code === 0) return 0;
        const refusal =
          code === EXIT_INTEGRITY ? 'integrity refusal' : restartRefusal(directory, limits);
        if (refusal !== null) {
          log.append('supervisor-stopped', { reason: refusal, exitCode: code });
          return code === EXIT_INTEGRITY ? EXIT_INTEGRITY : 1;
        }
        await sleep(limits.delayMs);
        await held.endOrphans();
        log.append('restart', { afterExitCode: code, delayMs: limits.delayMs });
      }
    });
  } finally {
    log.close();
  }
}

export function exitCodeOf(error: unknown): number {
  return isIntegrityFailure(error) ? EXIT_INTEGRITY : 1;
}
