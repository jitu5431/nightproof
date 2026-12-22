import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { hash, readJson, readText } from '../evidence/files.js';
import type { StateStore } from '../persistence/store.js';
import { byCodeUnit } from './checkout.js';
import { targetManifestSchema, targetSummarySchema } from './contracts.js';

const checkpointSchema = z.object({
  phase: z.literal('finished'),
  state: z.object({
    nodes: z.object({ runner: z.object({ content: z.object({ completed: z.int() }) }) }),
  }),
});

/** Compare the plan, SQLite ledger, checkpoint and patches; throw on any disagreement. */
export function checkConsistency(
  store: StateStore,
  directory: string,
  runId: string,
): { experiments: number; patches: number; interruptedAndRetried: string[] } {
  const { mutants } = readJson(join(directory, 'manifest.json'), targetManifestSchema);
  const summary = readJson(join(directory, 'summary.json'), targetSummarySchema);
  const planned = mutants.map((mutant) => `${runId}:${mutant.id}`).sort(byCodeUnit);
  const recorded = store.listExperiments(runId);
  const isRemeasured = (item: { id: string }): boolean => item.id.startsWith(`${runId}:r-`);
  const experiments = recorded.filter((item) => !isRemeasured(item));
  const remeasured = recorded.filter(isRemeasured);
  const events = store.listEvents(runId);
  const completed = events.filter((event) => event.kind === 'experiment.completed');
  const finished = new Set(
    events
      .filter((event) => event.kind === 'remeasure.completed')
      .map((event) => event.id.replace(/:completed$/, '')),
  );
  if (
    finished.size !== remeasured.length ||
    !remeasured.every((item) => item.status === 'completed' && finished.has(item.id)) ||
    !(summary.remeasure?.results ?? []).every((item) => finished.has(`${runId}:${item.id}`))
  )
    throw new Error('The before/after ledger and summary disagree');
  const checkpoint = checkpointSchema.parse(store.latestCheckpoint(runId)?.snapshot);
  const same = (ids: string[]): boolean =>
    JSON.stringify(ids.sort(byCodeUnit)) === JSON.stringify(planned);
  if (
    new Set(planned).size !== planned.length ||
    !experiments.every((item) => item.status === 'completed') ||
    !same(experiments.map((item) => item.id)) ||
    !same(completed.map((event) => event.id.replace(/:completed$/, ''))) ||
    summary.results.length !== planned.length ||
    checkpoint.state.nodes.runner.content.completed !== planned.length
  )
    throw new Error('The ledger, checkpoint and plan disagree');
  const patches = join(directory, 'patches');
  const files = existsSync(patches) ? readdirSync(patches) : [];
  const accepted = summary.verdicts.filter((verdict) => verdict.accepted);
  if (
    files.length !== accepted.length ||
    !accepted.every(
      (verdict) => hash(readText(join(patches, `${verdict.mutantId}.patch`))) === verdict.patchHash,
    )
  )
    throw new Error('Patches and accepted verdicts disagree');
  return {
    experiments: planned.length,
    patches: files.length,
    interruptedAndRetried: experiments.filter((item) => item.attempts > 1).map((item) => item.id),
  };
}
