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
  const experiments = store.listExperiments(runId);
  const completed = store
    .listEvents(runId)
    .filter((event) => event.kind === 'experiment.completed');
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
