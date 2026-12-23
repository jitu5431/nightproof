import type { LoggedEvent } from './facts.js';

/** The same experiment ID in the same stage. A remeasurement has an ID and a stage of its own. */
const identity = (event: LoggedEvent): string =>
  `${event.experimentId ?? event.mutantId ?? ''} ${event.stage ?? ''}`;
const isRun = (event: LoggedEvent): boolean =>
  event.kind === 'experiment-start' || event.kind === 'experiment-end';

/** How many values occur more than once. */
export function repeated(values: readonly string[]): number {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts.values()].filter((count) => count > 1).length;
}

/** Completed experiments, planned remeasurements among them, and any that completed twice. */
export function completionFacts(events: readonly LoggedEvent[]) {
  const ends = events.filter((event) => event.kind === 'experiment-end');
  const ended = new Set<string>();
  let startedAgainAfterEnd = 0;
  for (const event of events.filter(isRun)) {
    if (event.kind === 'experiment-end') ended.add(identity(event));
    else if (ended.has(identity(event))) startedAgainAfterEnd++;
  }
  return {
    total: ends.length,
    existingSuite: ends.filter((event) => event.stage === 'existing-suite').length,
    remeasurements: ends.filter((event) => event.stage === 'remeasure').length,
    duplicates: repeated(ends.map(identity)),
    startedAgainAfterEnd,
  };
}

/** Every supervisor start by number, including one that its preflight refused. */
export function supervisorStarts(events: readonly LoggedEvent[]) {
  const starts = events.flatMap((event, index) =>
    event.kind === 'process-start' && event['role'] === 'supervisor' ? [index] : [],
  );
  const described = starts.map((from, index) => {
    const own = events.slice(from, starts[index + 1]);
    const checks = own.filter((event) => event.kind === 'preflight-check');
    const command = own[0]?.['command'];
    return {
      firstSequence: own[0]?.sequence ?? null,
      lastSequence: own.at(-1)?.sequence ?? null,
      startedAt: own[0]?.timestamp ?? null,
      lastEventAt: own.at(-1)?.timestamp ?? null,
      lastEvent: own.at(-1)?.kind ?? null,
      withStartOption: typeof command === 'string' && command.split(' ').includes('--start'),
      preflightChecks: checks.length,
      preflightFailed: checks
        .filter((event) => event['passed'] === false)
        .map((event) => event['check']),
      createdCampaign: own.some((event) => event.kind === 'campaign-created'),
    };
  });
  return Object.fromEntries(described.map((start, index) => [String(index + 1), start]));
}

/** From the first start of an interrupted experiment to its end, keyed by sequence number. */
export function recoveryTimeline(
  events: readonly LoggedEvent[],
): Record<string, Record<string, unknown>> {
  const interrupted = new Set(
    events.filter((event) => event.kind === 'experiment-interrupted').map(identity),
  );
  const about = (event: LoggedEvent): boolean => isRun(event) && interrupted.has(identity(event));
  const from = events.findIndex(about);
  if (from < 0) return {};
  const to = events.findLastIndex(about);
  const names = [
    'mutantId',
    'attempt',
    'outcome',
    'supervisorPid',
    'pid',
    'previousPid',
    'role',
    'evidence',
  ];
  return Object.fromEntries(
    events.slice(from, to + 1).map((event) => [
      String(event.sequence),
      {
        kind: event.kind,
        at: event.timestamp,
        ...Object.fromEntries(
          names.filter((name) => event[name] !== undefined).map((name) => [name, event[name]]),
        ),
      },
    ]),
  );
}

/** Problems with the kept evidence and the rerun of every interruption in the log. */
export function interruptionProblems(
  events: readonly LoggedEvent[],
  exported: ReadonlySet<string>,
  storedOutcome: (path: string) => string,
): string[] {
  const problems: string[] = [];
  if (completionFacts(events).duplicates > 0) problems.push('an experiment completed twice');
  for (const event of events) {
    const batch = `batches/${event.batchId ?? ''}`;
    const mutant = event.mutantId ?? '';
    if (event.kind === 'interruption-preserved') {
      const evidence = event['evidence'];
      const path = `${batch}/${typeof evidence === 'string' ? evidence : ''}/interrupted.json`;
      if (!exported.has(path)) problems.push(`${path}: the interrupted evidence is missing`);
    }
    if (event.kind !== 'experiment-interrupted') continue;
    const rerun = events.filter(
      (item) => isRun(item) && item.sequence > event.sequence && identity(item) === identity(event),
    );
    const end = rerun.find((item) => item.kind === 'experiment-end');
    if (rerun[0]?.kind !== 'experiment-start' || !end)
      problems.push(`${mutant}: the interrupted experiment was not run again`);
    else if (event.stage === 'existing-suite') {
      const path = `${batch}/experiments/${mutant}/result.json`;
      if (!exported.has(path)) problems.push(`${path}: the result of the rerun is missing`);
      else if (storedOutcome(path) !== end.outcome)
        problems.push(`${mutant}: the result of the rerun differs from the event log`);
    }
  }
  return problems;
}
