import { existsSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { readJson } from '../evidence/files.js';
import type { SpawnObserver } from '../execution/process.js';
import { SANDBOX_EXEC } from '../execution/sandbox.js';
import { ownedSchema, readProcess, sameStart, type OwnedProcess } from './processes.js';

const fileOf = (directory: string): string => join(directory, 'processes.json');

/** What the last campaign process recorded as running when it stopped. */
export function recordedSpawns(directory: string): OwnedProcess[] {
  return existsSync(fileOf(directory)) ? readJson(fileOf(directory), z.array(ownedSchema)) : [];
}

/** Keeps a durable record of every process group this campaign process has started. */
export class SpawnTracker implements SpawnObserver {
  private readonly live = new Map<number, OwnedProcess>();

  constructor(private readonly directory: string) {
    this.save();
  }

  started(pid: number, command: readonly string[]): void {
    let startedAt = '';
    try {
      startedAt = readProcess(pid)?.startedAt ?? '';
    } catch {
      // Recorded as unknown, which a later recovery refuses to signal.
    }
    this.live.set(pid, {
      pid,
      startedAt,
      command: command.join(' '),
      afterExec: command[0] === SANDBOX_EXEC ? command.slice(3).join(' ') : null,
      role: command[0] === 'tirion' ? 'generation' : 'helper',
    });
    this.save();
  }

  ended(pid: number): void {
    this.live.delete(pid);
    this.save();
  }

  /** End only groups whose leader is still the direct child that this process started. */
  endAll(): void {
    for (const { pid, startedAt } of this.live.values()) {
      try {
        const row = readProcess(pid);
        if (row?.ppid === process.pid && row.pgid === pid && sameStart(row.startedAt, startedAt))
          process.kill(-pid, 'SIGKILL');
      } catch {
        // Unreadable or already gone; the target driver also stops when its parent does.
      }
    }
  }

  // Survives a killed process without an fsync, which only matters for power loss.
  private save(): void {
    const temporary = `${fileOf(this.directory)}.tmp`;
    writeFileSync(temporary, JSON.stringify([...this.live.values()]), { mode: 0o600 });
    renameSync(temporary, fileOf(this.directory));
  }
}
