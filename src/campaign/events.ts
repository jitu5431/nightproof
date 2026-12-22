import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { readText } from '../evidence/files.js';
import { sanitizeText } from '../execution/process.js';
import { byCodeUnit } from '../target/checkout.js';
import { OUTCOME_CLASSES, type OutcomeClass } from '../target/outcomes.js';

export const eventSchema = z.looseObject({
  sequence: z.int().positive(),
  timestamp: z.iso.datetime(),
  elapsedMs: z.number().nonnegative(),
  kind: z.string().min(1),
});
export type CampaignEvent = z.infer<typeof eventSchema>;
export type LogEvent = (kind: string, fields: Record<string, unknown>) => void;
export const EVENTS_FILE = 'campaign-events.jsonl';

/** Redact secrets in every string and show the home directory as `~`. */
export function sanitizeValue(value: unknown): unknown {
  if (typeof value === 'string') return sanitizeText(value.replaceAll(homedir(), '~'));
  if (Array.isArray(value)) return value.map(sanitizeValue);
  if (value !== null && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, sanitizeValue(item)]),
    );
  return value;
}

export function readEvents(directory: string): CampaignEvent[] {
  const path = join(directory, EVENTS_FILE);
  if (!existsSync(path)) return [];
  return readText(path)
    .split('\n')
    .filter((line) => line !== '')
    .flatMap((line) => {
      try {
        return [eventSchema.parse(JSON.parse(line))];
      } catch {
        // Only a write cut off by a crash; the next append starts a new line.
        return [];
      }
    });
}

/** Append-only, fsynced and numbered across every process that writes to it. */
export class EventLog {
  private readonly path: string;
  private readonly mutex: DatabaseSync;
  private origin: number | null = null;

  constructor(readonly directory: string) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.path = join(directory, EVENTS_FILE);
    // SQLite releases this lock by itself if a writer is killed.
    this.mutex = new DatabaseSync(join(directory, 'events-lock.sqlite'));
    this.mutex.exec('PRAGMA busy_timeout=10000');
  }

  append: LogEvent = (kind, fields) => {
    this.mutex.exec('BEGIN IMMEDIATE');
    const file = openSync(this.path, 'a+', 0o600);
    try {
      const { size } = fstatSync(file);
      const tail = Buffer.alloc(Math.min(size, 256 * 1024));
      readSync(file, tail, 0, tail.length, size - tail.length);
      const text = tail.toString('utf8');
      const previous = [...text.matchAll(/^\{"sequence":(\d+),.*\}$/gm)].at(-1)?.[1];
      const now = new Date();
      this.origin ??= Date.parse(readEvents(this.directory)[0]?.timestamp ?? now.toISOString());
      const event = {
        sequence: Number(previous ?? 0) + 1,
        timestamp: now.toISOString(),
        elapsedMs: Math.max(0, now.getTime() - this.origin),
        kind,
        ...(sanitizeValue(fields) as object),
      };
      const separator = size > 0 && !text.endsWith('\n') ? '\n' : '';
      writeSync(file, `${separator}${JSON.stringify(event)}\n`);
      fsyncSync(file);
    } finally {
      closeSync(file);
      this.mutex.exec('ROLLBACK');
    }
  };

  close(): void {
    this.mutex.close();
  }
}

interface ClassTotals {
  count: number;
  rate: number;
  durationMs: number;
}
export interface CampaignSummary {
  events: number;
  batches: { started: number; completed: number; failed: number };
  targets: Record<string, { experiments: number; classes: Record<OutcomeClass, ClassTotals> }>;
  remeasurements: number;
  remeasurementMs: number;
  acceptedTests: number;
  rejectedTests: number;
  modelCalls: { started: number; finished: number; interrupted: number; durationMs: number };
  waitingMs: number;
  restarts: number;
  interruptedExperiments: number;
  windowMs: number;
  /** Killed, survived and uncertain only. Timeouts are never throughput. */
  validResultsPerHour: number | null;
  productiveMinutes: number;
  notProductiveMinutes: Record<'test-timeout' | 'case-timeout' | 'other-invalid', number>;
}

const text = (event: CampaignEvent, key: string): string => {
  const value = event[key];
  return typeof value === 'string' ? value : '';
};
const amount = (event: CampaignEvent, key: string): number => {
  const value = event[key];
  return typeof value === 'number' ? value : 0;
};

/** Every number in every summary, recomputed from the event file alone. */
export function summarize(events: readonly CampaignEvent[], batchId?: string): CampaignSummary {
  const relevant = events.filter((event) => batchId === undefined || event['batchId'] === batchId);
  const of = (kind: string): CampaignEvent[] => relevant.filter((event) => event.kind === kind);
  const ends = [
    ...new Map(of('experiment-end').map((event) => [text(event, 'experimentId'), event])).values(),
  ];
  const first = ends.filter((event) => event['stage'] === 'existing-suite');
  const again = ends.filter((event) => event['stage'] === 'remeasure');
  const total = (items: readonly CampaignEvent[], key = 'durationMs'): number =>
    items.reduce((sum, event) => sum + amount(event, key), 0);
  const inClass = (name: OutcomeClass, items = first): CampaignEvent[] =>
    items.filter((event) => event['outcomeClass'] === name);
  const targets: CampaignSummary['targets'] = {};
  for (const name of [...new Set(first.map((event) => text(event, 'target')))].sort(byCodeUnit)) {
    const own = first.filter((event) => event['target'] === name);
    const classes = OUTCOME_CLASSES.map((item): [OutcomeClass, ClassTotals] => {
      const found = inClass(item, own);
      return [
        item,
        { count: found.length, rate: found.length / own.length, durationMs: total(found) },
      ];
    });
    targets[name] = {
      experiments: own.length,
      classes: Object.fromEntries(classes) as Record<OutcomeClass, ClassTotals>,
    };
  }
  const valid = (['killed', 'survived', 'uncertain'] as const).flatMap((name) => inClass(name));
  const started = events.find((event) => event.kind === 'window-start');
  const last = events.findLast((event) => event.kind === 'window-end') ?? events.at(-1);
  const windowMs = started && last ? Date.parse(last.timestamp) - Date.parse(started.timestamp) : 0;
  const minutes = (name: OutcomeClass): number => total(inClass(name)) / 60000;
  const batchEnds = of('batch-end');
  return {
    events: relevant.length,
    batches: {
      started: new Set(of('batch-start').map((event) => text(event, 'batchId'))).size,
      completed: batchEnds.filter((event) => event['outcome'] === 'completed').length,
      failed: batchEnds.filter((event) => event['outcome'] === 'failed').length,
    },
    targets,
    remeasurements: again.length,
    remeasurementMs: total(again),
    acceptedTests: of('candidate-verified').filter((event) => event['accepted'] === true).length,
    rejectedTests: of('candidate-verified').filter((event) => event['accepted'] === false).length,
    modelCalls: {
      started: of('model-call-started').length,
      finished: of('model-call-finished').length,
      interrupted: of('model-call-interrupted').length,
      durationMs: total(of('model-call-finished')),
    },
    waitingMs: total(of('waiting-end')),
    restarts: of('restart').length,
    interruptedExperiments: of('experiment-interrupted').length,
    windowMs,
    validResultsPerHour: windowMs > 0 ? valid.length / (windowMs / 3600000) : null,
    productiveMinutes: total(valid) / 60000,
    notProductiveMinutes: {
      'test-timeout': minutes('test-timeout'),
      'case-timeout': minutes('case-timeout'),
      'other-invalid': minutes('other-invalid'),
    },
  };
}
