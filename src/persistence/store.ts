import { mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  checkpointSchema,
  experimentSchema,
  runSchema,
  executionEventSchema,
  type Checkpoint,
  type Experiment,
  type Run,
  type ExecutionEvent,
} from '../domain/models.js';

const transitions: Record<Run['status'], readonly Run['status'][]> = {
  pending: ['running', 'failed'],
  running: ['running', 'paused', 'succeeded', 'failed'],
  paused: ['running', 'failed'],
  failed: ['running'],
  succeeded: [],
};

/** One local writer. WAL checkpoints commit before Omega advances to the next step. */
export class StateStore {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path);
    try {
      if (path !== ':memory:') chmodSync(path, 0o600);
      this.db.exec(
        'PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;',
      );
      const version = this.db.prepare('PRAGMA user_version').get()?.['user_version'];
      if (version !== 0 && version !== 1) throw new Error('Unsupported database schema version');
      if (version === 0)
        this.db.exec(`
        BEGIN IMMEDIATE;
        CREATE TABLE runs (id TEXT PRIMARY KEY, document TEXT NOT NULL CHECK(json_valid(document)));
        CREATE TABLE experiments (
          id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
          document TEXT NOT NULL CHECK(json_valid(document))
        );
        CREATE INDEX experiments_run ON experiments(run_id);
        CREATE TABLE checkpoints (
          id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
          sequence INTEGER NOT NULL, document TEXT NOT NULL CHECK(json_valid(document)),
          UNIQUE(run_id, sequence)
        );
        CREATE TABLE events (
          id TEXT PRIMARY KEY, run_id TEXT NOT NULL REFERENCES runs(id),
          document TEXT NOT NULL CHECK(json_valid(document))
        );
        CREATE INDEX events_run ON events(run_id);
        PRAGMA user_version=1;
        COMMIT;
      `);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  createRun(value: Run): void {
    const run = runSchema.parse(value);
    if (run.status !== 'pending') throw new Error('New runs must be pending');
    this.db.prepare('INSERT INTO runs VALUES (?, ?)').run(run.id, JSON.stringify(run));
  }

  getRun(id: string): Run | undefined {
    return this.read(this.db.prepare('SELECT document FROM runs WHERE id=?').get(id), runSchema);
  }

  setRunStatus(id: string, status: Run['status']): void {
    this.transaction(() => {
      const run = this.getRun(id);
      if (!run) throw new Error('Run not found');
      if (!transitions[run.status].includes(status))
        throw new Error('Invalid run status transition');
      const next = runSchema.parse({ ...run, status, updatedAt: new Date().toISOString() });
      this.db.prepare('UPDATE runs SET document=? WHERE id=?').run(JSON.stringify(next), id);
    });
  }

  saveExperiment(value: Experiment): void {
    const experiment = experimentSchema.parse(value);
    const existing = this.getExperiment(experiment.id);
    if (
      existing &&
      (existing.runId !== experiment.runId || existing.createdAt !== experiment.createdAt)
    ) {
      throw new Error('Experiment identity cannot change');
    }
    this.db
      .prepare(
        `INSERT INTO experiments VALUES (?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET document=excluded.document`,
      )
      .run(experiment.id, experiment.runId, JSON.stringify(experiment));
  }

  /** Commit an experiment and its ledger event together; a repeated event ID is refused. */
  recordExperiment(experiment: Experiment, value: ExecutionEvent): void {
    const event = executionEventSchema.parse(value);
    if (event.runId !== experiment.runId) throw new Error('Experiment/event run mismatch');
    this.transaction(() => {
      this.saveExperiment(experiment);
      this.db
        .prepare('INSERT INTO events VALUES (?, ?, ?)')
        .run(event.id, event.runId, JSON.stringify(event));
    });
  }

  getExperiment(id: string): Experiment | undefined {
    return this.read(
      this.db.prepare('SELECT document FROM experiments WHERE id=?').get(id),
      experimentSchema,
    );
  }

  listExperiments(runId: string): Experiment[] {
    return this.db
      .prepare('SELECT document FROM experiments WHERE run_id=? ORDER BY id')
      .all(runId)
      .map((row) => experimentSchema.parse(this.decode(row)));
  }

  latestCheckpoint(runId: string): Checkpoint | undefined {
    return this.read(
      this.db
        .prepare('SELECT document FROM checkpoints WHERE run_id=? ORDER BY sequence DESC LIMIT 1')
        .get(runId),
      checkpointSchema,
    );
  }

  listEvents(runId: string): ExecutionEvent[] {
    return this.db
      .prepare('SELECT document FROM events WHERE run_id=? ORDER BY rowid')
      .all(runId)
      .map((row) => executionEventSchema.parse(this.decode(row)));
  }

  /** Events of one kind from every run, oldest first. */
  listEventsSince(kind: string, timestamp: string): ExecutionEvent[] {
    return this.db
      .prepare(
        "SELECT document FROM events WHERE json_extract(document, '$.kind')=? AND json_extract(document, '$.timestamp')>=? ORDER BY rowid",
      )
      .all(kind, timestamp)
      .map((row) => executionEventSchema.parse(this.decode(row)));
  }

  recordProgress(value: Omit<Checkpoint, 'sequence'>, event: ExecutionEvent): Checkpoint {
    return this.transaction(() => {
      const existing = this.read(
        this.db.prepare('SELECT document FROM checkpoints WHERE id=?').get(value.id),
        checkpointSchema,
      );
      const checkedEvent = executionEventSchema.parse(event);
      if (checkedEvent.runId !== value.runId) throw new Error('Checkpoint/event run mismatch');
      const sequence =
        existing?.sequence ?? (this.latestCheckpoint(value.runId)?.sequence ?? 0) + 1;
      const checkpoint = checkpointSchema.parse({ ...value, sequence });
      if (existing) {
        const savedEvent = this.read(
          this.db.prepare('SELECT document FROM events WHERE id=?').get(event.id),
          executionEventSchema,
        );
        if (
          JSON.stringify(existing) !== JSON.stringify(checkpoint) ||
          JSON.stringify(savedEvent) !== JSON.stringify(checkedEvent)
        ) {
          throw new Error('Conflicting checkpoint replay');
        }
        return existing;
      }
      this.db
        .prepare('INSERT INTO checkpoints VALUES (?, ?, ?, ?)')
        .run(checkpoint.id, checkpoint.runId, checkpoint.sequence, JSON.stringify(checkpoint));
      this.db
        .prepare('INSERT INTO events VALUES (?, ?, ?)')
        .run(checkedEvent.id, checkedEvent.runId, JSON.stringify(checkedEvent));
      return checkpoint;
    });
  }

  private decode(row: Record<string, unknown>): unknown {
    if (typeof row['document'] !== 'string') throw new Error('Corrupt stored document');
    try {
      return JSON.parse(row['document']) as unknown;
    } catch {
      throw new Error('Corrupt stored JSON');
    }
  }

  private read<T>(row: Record<string, unknown> | undefined, schema: z.ZodType<T>): T | undefined {
    return row ? schema.parse(this.decode(row)) : undefined;
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
