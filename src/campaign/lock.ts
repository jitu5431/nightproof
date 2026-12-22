import { randomUUID } from 'node:crypto';
import { existsSync, linkSync, renameSync, rmSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { atomicWrite, readJson } from '../evidence/files.js';
import { IntegrityError, UncertainOrphanError } from './integrity.js';
import {
  endOwnedOrphans,
  identitySchema,
  isAlive,
  ownedSchema,
  ownIdentity,
  readProcesses,
  type Identity,
  type ProcessTable,
} from './processes.js';
import { recordedSpawns } from './spawns.js';

export const lockSchema = z.object({
  campaignId: z.string(),
  token: z.string(),
  ownerKind: z.enum(['supervisor', 'manual']),
  acquiredAt: z.iso.datetime(),
  /** The supervisor, or the manual process that takes its place. */
  supervisor: identitySchema.extend({ hostname: z.string() }),
  /** The supervised campaign process, which leads its own process group. */
  child: ownedSchema.extend({ processGroup: z.int().positive() }).nullable(),
});
export type CampaignLock = z.infer<typeof lockSchema>;

export interface LockOptions {
  directory: string;
  campaignId: string;
  ownerKind: CampaignLock['ownerKind'];
  log: (kind: string, fields: Record<string, unknown>) => void;
  table?: ProcessTable;
  waits?: { selfExitMs: number; generationExitMs: number; graceMs: number };
}
const WAITS = { selfExitMs: 12000, generationExitMs: 130000, graceMs: 10000 };

/** Create a file with its full content, or fail if it already exists. */
function createExclusive(path: string, value: unknown): boolean {
  const temporary = `${path}.${randomUUID()}.new`;
  atomicWrite(temporary, `${JSON.stringify(value, null, 2)}\n`);
  try {
    linkSync(temporary, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    rmSync(temporary, { force: true });
  }
}

export class HeldLock {
  constructor(
    readonly options: LockOptions,
    readonly token: string,
  ) {}

  private get path(): string {
    return join(this.options.directory, 'lock.json');
  }

  /** Stop whatever a dead child left behind before another one starts. */
  async endOrphans(): Promise<void> {
    const { child } = this.read();
    try {
      await settle(this.options, child ? [child] : []);
    } catch (error) {
      if (error instanceof UncertainOrphanError)
        this.options.log('uncertain-orphan', { reason: error.message });
      throw error;
    }
  }

  read(): CampaignLock {
    const lock = readJson(this.path, lockSchema);
    if (lock.token !== this.token) throw new IntegrityError('The campaign lock has another owner');
    return lock;
  }

  /** Called by the supervised process, which inherits the lock through its token. */
  registerChild(): void {
    const identity = ownIdentity();
    const child = { ...identity, role: 'campaign', afterExec: null, processGroup: identity.pid };
    atomicWrite(this.path, `${JSON.stringify({ ...this.read(), child }, null, 2)}\n`);
    this.options.log('lock-inherited', { pid: identity.pid });
  }

  release(): void {
    this.read();
    this.options.log('lock-released', { ownerKind: this.options.ownerKind });
    rmSync(this.path);
  }
}

function settle(options: LockOptions, children: z.infer<typeof ownedSchema>[]): Promise<void> {
  return endOwnedOrphans({
    // Its preflight, and its batches, which are ordinary runs named after the campaign.
    profilePrefixes: [
      `${options.directory}/`,
      `${resolve(options.directory, '../../runs', options.campaignId)}-`,
    ],
    owned: [...children, ...recordedSpawns(options.directory)],
    table: options.table ?? readProcesses,
    log: options.log,
    ...(options.waits ?? WAITS),
  });
}

function isDead(identity: Identity & { hostname?: string }, options: LockOptions): boolean {
  if (identity.hostname !== undefined && identity.hostname !== hostname())
    throw new UncertainOrphanError('uncertain-orphan: the lock belongs to another computer');
  try {
    return !isAlive(identity, (options.table ?? readProcesses)());
  } catch {
    throw new UncertainOrphanError('uncertain-orphan: process information cannot be read');
  }
}

const claimSchema = z.object({ token: z.string(), claimant: identitySchema });

/** Claim the right to take over. A stale claim is cleared under the same rule, one at a time. */
function claimTakeover(path: string, token: string, claimant: Identity, options: LockOptions) {
  const claim = { token, claimant };
  if (createExclusive(path, claim)) return true;
  const clearing = `${path}.clearing`;
  if (!createExclusive(clearing, claim)) return false;
  try {
    if (existsSync(path)) {
      if (!isDead(readJson(path, claimSchema).claimant, options)) return false;
      options.log('lock-stale-claim-cleared', {});
      rmSync(path);
    }
    return createExclusive(path, claim);
  } finally {
    rmSync(clearing, { force: true });
  }
}

export async function acquireLock(options: LockOptions): Promise<HeldLock> {
  const { directory, campaignId, ownerKind, log } = options;
  const path = join(directory, 'lock.json');
  const takeover = join(directory, 'lock.takeover');
  const identity = ownIdentity();
  const token = randomUUID();
  const lock: CampaignLock = {
    campaignId,
    token,
    ownerKind,
    acquiredAt: new Date().toISOString(),
    supervisor: { ...identity, hostname: hostname() },
    child: null,
  };
  const refuse = (reason: string): never => {
    log('lock-refused', { ownerKind, pid: identity.pid, reason });
    throw new IntegrityError(`Campaign lock refused: ${reason}`);
  };
  const held = new HeldLock(options, token);
  if (!existsSync(takeover) && createExclusive(path, lock)) {
    log('lock-acquired', { ownerKind, pid: identity.pid });
    return held;
  }
  let claimed = false;
  try {
    if (existsSync(path) && !isDead(readJson(path, lockSchema).supervisor, options))
      refuse('another owner is alive');
    claimed = claimTakeover(takeover, token, identity, options);
    if (!claimed) refuse('another recovery is in progress');
    // Someone may have finished a takeover before this claim, so the owner is checked again.
    const old = existsSync(path) ? readJson(path, lockSchema) : null;
    if (old && !isDead(old.supervisor, options)) refuse('another owner is alive');
    await settle(options, old?.child ? [old.child] : []);
    const next = `${path}.${token}.next`;
    atomicWrite(next, `${JSON.stringify(lock, null, 2)}\n`);
    renameSync(next, path);
    log('lock-takeover', {
      ownerKind,
      pid: identity.pid,
      previousPid: old?.supervisor.pid ?? null,
    });
    return held;
  } catch (error) {
    if (error instanceof UncertainOrphanError)
      log('uncertain-orphan', { ownerKind, pid: identity.pid, reason: error.message });
    throw error;
  } finally {
    if (claimed) rmSync(takeover, { force: true });
  }
}
