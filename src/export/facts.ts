import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { readJson, readText } from '../evidence/files.js';
import { byCodeUnit } from '../target/checkout.js';
import { resultSchema, targetSummarySchema, verdictSchema } from '../target/contracts.js';
import { MANIFEST, manifestSchema } from './export.js';
import { completionFacts, recoveryTimeline, repeated, supervisorStarts } from './recovery.js';

const eventSchema = z.looseObject({
  sequence: z.int(),
  timestamp: z.iso.datetime(),
  kind: z.string(),
  batchId: z.string().optional(),
  target: z.string().optional(),
  mutantId: z.string().nullable().optional(),
  experimentId: z.string().optional(),
  stage: z.string().optional(),
  outcome: z.string().optional(),
  outcomeClass: z.string().optional(),
  durationMs: z.number().optional(),
  accepted: z.boolean().optional(),
  reason: z.string().optional(),
});
export type LoggedEvent = z.infer<typeof eventSchema>;
const campaignSchema = z.object({
  id: z.string(),
  commit: z.string(),
  driverHash: z.string(),
  windowStartedAt: z.iso.datetime(),
  windowEndsAt: z.iso.datetime(),
  config: z.object({ targets: z.array(z.string()) }),
});
const receiptSchema = z.object({ stdout: z.string() });
const replySchema = z.object({
  configured_model: z.string(),
  /** Absent when the call returned no answer. */
  effective_model: z.string().optional(),
  permissions: z.object({ mode: z.string(), auto_approved: z.int(), denied: z.int() }),
  tools: z.object({ calls: z.int() }),
  effective_restrictions: z.object({
    deny_patterns: z.array(z.string()),
    no_subagents: z.boolean(),
  }),
});
const exclusionsSchema = z.array(z.object({ mutants: z.array(z.string()) }));
const prioritiesSchema = z.array(z.object({ mutantId: z.string(), tier: z.int() }));

const queueSchema = z.object({
  targets: z.record(z.string(), z.object({ excluded: z.int() })).optional(),
});
const summarySchema = z.object({ events: z.int() });

export type Facts = Record<string, unknown>;

const round = (value: number, digits = 2): number => Number(value.toFixed(digits));
const minutes = (ms: number): number => round(ms / 60000);
function clock(ms: number): string {
  const seconds = Math.round(ms / 1000);
  const two = (value: number): string => String(value).padStart(2, '0');
  return `${String(Math.floor(seconds / 3600))}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}`;
}
const time = (event: LoggedEvent | undefined): number => Date.parse(event?.timestamp ?? '');
const total = (events: readonly LoggedEvent[]): number =>
  events.reduce((sum, event) => sum + (event.durationMs ?? 0), 0);
const distinct = (events: readonly LoggedEvent[]): Set<string> =>
  new Set(events.map((event) => event.mutantId ?? ''));

/** Every line must parse; unlike a running campaign, an export has no excuse for a cut line. */
export function readEventLog(folder: string): LoggedEvent[] {
  const lines = readText(join(folder, 'campaign-events.jsonl')).split('\n');
  if (lines.pop() !== '') throw new Error('The event log does not end with a complete line');
  return lines.map((line) => eventSchema.parse(JSON.parse(line)));
}

/** Exported files of one name, directly in each folder that matches. */
export function batchesOf(folder: string): string[] {
  return readdirSync(join(folder, 'batches')).sort(byCodeUnit);
}

function detection(
  results: readonly LoggedEvent[],
  extra: ReadonlySet<string>,
): { before: number | null; after: number | null } {
  const valid = results.filter((event) => event.outcome !== 'invalid');
  const killed = valid.filter((event) => event.outcome === 'killed').length;
  const gained = valid.filter((event) => extra.has(event.mutantId ?? '')).length;
  const share = (count: number): number | null =>
    valid.length === 0 ? null : round((100 * count) / valid.length);
  return { before: share(killed), after: share(killed + gained) };
}

function rejections(verdicts: readonly LoggedEvent[]): Record<string, number> {
  const counts = { total: 0, grammar: 0, notRelevant: 0, noTest: 0, other: 0 };
  for (const { reason = '' } of verdicts) {
    counts.total++;
    if (reason.includes('test grammar')) counts.grammar++;
    else if (reason.includes('one of its assertions')) counts.notRelevant++;
    else if (reason.startsWith('no test was returned')) counts.noTest++;
    else counts.other++;
  }
  return counts;
}

function sonarFacts(
  folder: string,
  results: readonly LoggedEvent[],
  called: ReadonlySet<string>,
  accepted: ReadonlySet<string>,
): Facts | null {
  const path = join(folder, 'priorities.json');
  if (!existsSync(path)) return null;
  const tiers = new Map(readJson(path, prioritiesSchema).map((item) => [item.mutantId, item.tier]));
  const about = (tier: number): Facts => {
    const own = results.filter((event) => tiers.get(event.mutantId ?? '') === tier);
    const valid = own.filter((event) => event.outcome !== 'invalid');
    const survived = valid.filter((event) => event.outcome === 'survived');
    const count = (ids: ReadonlySet<string>): number =>
      survived.filter((event) => ids.has(event.mutantId ?? '')).length;
    return {
      mutants: own.length,
      valid: valid.length,
      survived: survived.length,
      survivalPercent: valid.length === 0 ? null : round((100 * survived.length) / valid.length, 1),
      survivorsGivenToModel: count(called),
      acceptedTests: count(accepted),
    };
  };
  return { flaggedFunctions: about(1), otherFunctions: about(2) };
}

function agentFacts(folder: string): Facts {
  const facts = { records: 0, permissionPrompts: 0, toolCalls: 0, restricted: 0 };
  const models = new Set<string>();
  const { files } = readJson(join(folder, MANIFEST), manifestSchema);
  for (const { path } of files.filter((file) => file.path.endsWith('command.json'))) {
    if (!path.includes('/generation.')) continue;
    const { stdout } = readJson(join(folder, path), receiptSchema);
    const reply = replySchema.parse(JSON.parse(stdout));
    facts.records++;
    facts.permissionPrompts += reply.permissions.auto_approved + reply.permissions.denied;
    facts.toolCalls += reply.tools.calls;
    const { deny_patterns: denied, no_subagents: alone } = reply.effective_restrictions;
    if (reply.permissions.mode === 'fail-on-ask' && denied.includes('*') && alone)
      facts.restricted++;
    models.add(reply.effective_model ?? reply.configured_model);
  }
  return { ...facts, models: [...models].sort(byCodeUnit) };
}

function countBy(events: readonly LoggedEvent[], key: 'outcome' | 'outcomeClass') {
  const counts: Record<string, number> = {};
  for (const event of events) counts[event[key] ?? ''] = (counts[event[key] ?? ''] ?? 0) + 1;
  return counts;
}

/** Everything the documentation states about a campaign, computed from its exported files alone. */
export function computeFacts(folder: string): Facts {
  const events = readEventLog(folder);
  const campaign = readJson(join(folder, 'campaign.json'), campaignSchema);
  const manifest = readJson(join(folder, MANIFEST), manifestSchema);
  const of = (kind: string): LoggedEvent[] => events.filter((event) => event.kind === kind);
  const ends = of('experiment-end');
  const results = ends.filter((event) => event.stage === 'existing-suite');
  const again = ends.filter((event) => event.stage === 'remeasure');
  const verdicts = of('candidate-verified');
  const accepted = verdicts.filter((event) => event.accepted === true);
  const acceptedIds = distinct(accepted);
  const calls = of('model-call-started');
  const called = distinct(calls);
  const finished = of('model-call-finished');
  const outcome = (items: readonly LoggedEvent[], name: string): LoggedEvent[] =>
    items.filter((event) => event.outcome === name);
  const survivors = distinct(outcome(results, 'survived'));
  const extra = new Set([...distinct(outcome(again, 'killed'))].filter((id) => survivors.has(id)));
  const flippedBack = again.filter((event, index) =>
    again
      .slice(0, index)
      .some((past) => past.mutantId === event.mutantId && past.outcome === 'killed')
      ? event.outcome !== 'killed'
      : false,
  ).length;
  const byTarget = (items: readonly LoggedEvent[]): Record<string, number> =>
    Object.fromEntries(
      campaign.config.targets.map((id) => [
        id,
        items.filter((event) => event.target === id).length,
      ]),
    );
  const [started] = of('window-start');
  const [ended] = of('window-end');
  const windowMs = time(ended) - Date.parse(campaign.windowStartedAt);
  const deadline = Date.parse(campaign.windowEndsAt);
  const begins = [...of('batch-start'), ...of('sweep-start')];
  const productive = total(results.filter((event) => event.outcome !== 'invalid'));
  const spent = {
    productive,
    invalid: total(outcome(results, 'invalid')),
    generation: total(finished),
    remeasurement: total(again),
    verification: total(verdicts),
  };
  const sum = Object.values(spent).reduce((all, ms) => all + ms, 0);
  const excluded = new Set(
    readJson(join(folder, 'exclusions.json'), exclusionsSchema).flatMap((item) => item.mutants),
  );
  const ran = distinct(results);
  const original = (path: string): string | null =>
    manifest.files.find((file) => file.path === path)?.originalSha256 ?? null;
  const starts = supervisorStarts(events);
  const [closed] = of('campaign-closed');
  return {
    campaign: campaign.id,
    commit: campaign.commit,
    driverSha256: campaign.driverHash,
    window: {
      startedAt: campaign.windowStartedAt,
      endedAt: ended?.timestamp ?? null,
      deadline: campaign.windowEndsAt,
      configuredMinutes: minutes(deadline - Date.parse(campaign.windowStartedAt)),
      // As the campaign's own summary measures it: from the logged start to the logged end.
      loggedMilliseconds: time(ended) - time(started),
      starts: of('window-start').length,
      loggedStart: started?.timestamp ?? null,
      duration: clock(windowMs),
      overrunSeconds: Math.round((time(ended) - deadline) / 1000),
      lastBatchStartBeforeDeadlineSeconds: Math.round(
        (deadline - Math.max(...of('batch-start').map(time))) / 1000,
      ),
      workStartedAfterDeadline: begins.filter((event) => time(event) > deadline).length,
      supervisorStartedAt: events[0]?.timestamp ?? null,
      // Several starts leave gaps between them, so no single span would be true.
      supervisorAlive:
        Object.keys(starts).length > 1 ? null : clock(time(events.at(-1)) - time(events[0])),
    },
    events: {
      logged: events.length,
      countedBySummary: readJson(join(folder, 'campaign-summary.json'), summarySchema).events,
    },
    supervisorStarts: starts,
    completedExperiments: completionFacts(events),
    recovery: recoveryTimeline(events),
    closure: {
      batchesCompleted: closed?.['batchesCompleted'] ?? null,
      batchesFailed: closed?.['batchesFailed'] ?? null,
      lastWorkerExitCode: of('child-exited').at(-1)?.['exitCode'] ?? null,
      lastEvent: events.at(-1)?.kind ?? null,
    },
    experiments: {
      mutants: ran.size,
      killed: outcome(results, 'killed').length,
      survived: survivors.size,
      uncertain: outcome(results, 'uncertain').length,
      invalid: outcome(results, 'invalid').length,
      byTarget: byTarget(results),
      byClass: countBy(results, 'outcomeClass'),
      classByTarget: Object.fromEntries(
        campaign.config.targets.map((id) => [
          id,
          countBy(
            results.filter((event) => event.target === id),
            'outcomeClass',
          ),
        ]),
      ),
    },
    batches: {
      started: of('batch-start').length,
      completed: outcome(of('batch-end'), 'completed').length,
      failed: outcome(of('batch-end'), 'failed').length,
    },
    modelCalls: {
      total: calls.length,
      finished: finished.length,
      failedExits: finished.filter((event) => event['exitCode'] !== 0).length,
      repeated: repeated(
        calls.map((event) => `${event.mutantId ?? ''} ${String(event['attempt'])}`),
      ),
      survivorsAsked: called.size,
      survivorsNeverAsked: [...survivors].filter((id) => !called.has(id)).length,
      generated: outcome(finished, 'generated').length,
      noAnswer: outcome(finished, 'no-answer').length,
      interrupted: of('model-call-interrupted').length,
    },
    acceptedTests: { total: accepted.length, ...byTarget(accepted) },
    rejectedTests: rejections(verdicts.filter((event) => event.accepted === false)),
    remeasurements: {
      total: again.length,
      survivors: distinct(again).size,
      flippedBack,
      ...countBy(again, 'outcome'),
    },
    extraKilled: {
      total: extra.size,
      targeted: [...extra].filter((id) => acceptedIds.has(id)).length,
      sideEffect: [...extra].filter((id) => !acceptedIds.has(id)).length,
    },
    detectionPercent: {
      all: detection(results, extra),
      ...Object.fromEntries(
        campaign.config.targets.map((id) => [
          id,
          detection(
            results.filter((event) => event.target === id),
            extra,
          ),
        ]),
      ),
    },
    minutes: {
      window: minutes(windowMs),
      ...Object.fromEntries(Object.entries(spent).map(([name, ms]) => [name, minutes(ms)])),
      baselinesAndSetup: minutes(windowMs - sum),
    },
    interruptions: {
      restarts: of('restart').length,
      waiting: of('waiting-start').length,
      interruptedExperiments: of('experiment-interrupted').length,
      processStarts: of('process-start').length,
      supervisorLost: of('supervisor-lost').length,
      lockTakeovers: of('lock-takeover').length,
      preserved: of('interruption-preserved').length,
      orphansSignalled: of('orphan-signalled').length,
    },
    agents: agentFacts(folder),
    exclusions: {
      ids: excluded.size,
      byTarget: Object.fromEntries(
        Object.entries(readJson(join(folder, 'queue.json'), queueSchema).targets ?? {}).map(
          ([id, item]) => [id, item.excluded],
        ),
      ),
      ran: [...ran].filter((id) => excluded.has(id)).length,
    },
    sonarqube: sonarFacts(folder, results, called, acceptedIds),
    originalSha256: {
      events: original('campaign-events.jsonl'),
      summary: original('campaign-summary.json'),
      queue: original('queue.json'),
      exclusions: original('exclusions.json'),
      sonarSnapshot:
        manifest.files.find((file) => /^sonar\/[^/]+\/snapshot\.json$/.test(file.path))
          ?.originalSha256 ?? null,
    },
  };
}

/** Results and verdicts stored by the batches, to compare with the event log. */
export function storedBatches(folder: string) {
  return batchesOf(folder).map((batch) => ({
    batch,
    summary: readJson(join(folder, 'batches', batch, 'summary.json'), targetSummarySchema),
  }));
}
export function storedVerdict(folder: string, path: string) {
  return readJson(join(folder, path), verdictSchema);
}
export function storedRemeasurement(folder: string, path: string) {
  return readJson(join(folder, path), resultSchema);
}
