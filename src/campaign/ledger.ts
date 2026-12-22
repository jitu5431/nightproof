import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';

const batchSchema = z.object({
  id: z.string(),
  position: z.int(),
  target: z.string(),
  status: z.enum(['pending', 'running', 'completed', 'failed']),
  /** Whether deferred survivors of this finished batch are being given to Tirion again. */
  sweeping: z.int(),
  deferred: z.int(),
  reason: z.string().nullable(),
});
export type Batch = z.infer<typeof batchSchema>;

const callSchema = z.object({
  id: z.int(),
  batch: z.string(),
  mutant: z.string(),
  attempt: z.int(),
  started_at: z.iso.datetime(),
  outcome: z.string().nullable(),
  duration_ms: z.number().nullable(),
  exit_code: z.int().nullable(),
});
export type LedgerCall = z.infer<typeof callSchema>;

export type MetaKey =
  | 'windowStartedAt'
  | 'windowEndsAt'
  | 'closedAt'
  | 'queueSha256'
  | 'pausedUntil'
  | 'transientFailures'
  | 'refusals'
  | 'generationDisabled';

/** One campaign's own record of its window, batches and model calls. */
export class CampaignLedger {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(
      `PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS batches(id TEXT PRIMARY KEY, position INTEGER UNIQUE NOT NULL,
        target TEXT NOT NULL, status TEXT NOT NULL, sweeping INTEGER NOT NULL DEFAULT 0,
        deferred INTEGER NOT NULL DEFAULT 0, reason TEXT);
      CREATE TABLE IF NOT EXISTS calls(id INTEGER PRIMARY KEY AUTOINCREMENT, batch TEXT NOT NULL,
        mutant TEXT NOT NULL, attempt INTEGER NOT NULL, started_at TEXT NOT NULL,
        outcome TEXT, duration_ms REAL, exit_code INTEGER);`,
    );
  }

  close(): void {
    this.db.close();
  }

  get(key: MetaKey): string | null {
    const row = this.db.prepare('SELECT value FROM meta WHERE key=?').get(key);
    return row ? z.string().parse(row['value']) : null;
  }
  set(key: MetaKey, value: string | null): void {
    if (value === null) this.db.prepare('DELETE FROM meta WHERE key=?').run(key);
    else this.db.prepare('INSERT OR REPLACE INTO meta VALUES (?, ?)').run(key, value);
  }

  addBatches(items: readonly { id: string; target: string }[]): void {
    const insert = this.db.prepare(
      "INSERT OR IGNORE INTO batches(id, position, target, status) VALUES (?, ?, ?, 'pending')",
    );
    this.db.exec('BEGIN IMMEDIATE');
    items.forEach((item, position) => insert.run(item.id, position, item.target));
    this.db.exec('COMMIT');
  }
  batches(): Batch[] {
    return this.db
      .prepare('SELECT * FROM batches ORDER BY position')
      .all()
      .map((row) => batchSchema.parse(row));
  }
  setStatus(id: string, status: Batch['status'], reason: string | null = null): void {
    this.db.prepare('UPDATE batches SET status=?, reason=? WHERE id=?').run(status, reason, id);
  }
  setSweep(id: string, sweeping: boolean, deferred: number): void {
    this.db
      .prepare('UPDATE batches SET sweeping=?, deferred=? WHERE id=?')
      .run(Number(sweeping), deferred, id);
  }

  startCall(batch: string, mutant: string, attempt: number, startedAt: string): number {
    const { lastInsertRowid } = this.db
      .prepare('INSERT INTO calls(batch, mutant, attempt, started_at) VALUES (?, ?, ?, ?)')
      .run(batch, mutant, attempt, startedAt);
    return Number(lastInsertRowid);
  }
  finishCall(
    id: number,
    outcome: string,
    durationMs: number | null,
    exitCode: number | null,
  ): void {
    this.db
      .prepare('UPDATE calls SET outcome=?, duration_ms=?, exit_code=? WHERE id=?')
      .run(outcome, durationMs, exitCode, id);
  }
  calls(): LedgerCall[] {
    return this.db
      .prepare('SELECT * FROM calls ORDER BY id')
      .all()
      .map((row) => callSchema.parse(row));
  }
}
