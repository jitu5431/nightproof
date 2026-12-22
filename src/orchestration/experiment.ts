import { existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { assertRunId, canonicalPath, hash, readJson, readText } from '../evidence/files.js';
import {
  EXPERIMENT_VERSION,
  verificationSchema,
  type Verification,
} from '../experiment/contracts.js';
import { SampleExperiment, readVerifiedResult } from '../experiment/engine.js';
import { PROJECT_ROOT } from '../experiment/python.js';
import {
  generateWithTirion,
  recoverStoragePreflight,
  type TestGenerator,
} from '../integrations/tirion.js';
import { alreadySucceeded, runDurableWorkflow, withRun } from './durable.js';

export interface SampleRunOptions {
  runId: string;
  dataDir: string;
  timeoutMs: number;
  requireExisting?: boolean;
  retryPreflight?: boolean;
  /** Deterministic test-only hooks; the CLI never supplies a substitute generator. */
  test?: { sourceDirectory?: string; generator: TestGenerator };
  pauseAfter?: 'planner' | 'writer';
  onCheckpoint?: (completed: readonly string[]) => void | Promise<void>;
}
export interface SampleRunOutcome {
  runId: string;
  status: 'paused' | 'succeeded';
  resumed: boolean;
  directory: string;
  verification: Verification | null;
}

export async function runSampleExperiment(options: SampleRunOptions): Promise<SampleRunOutcome> {
  assertRunId(options.runId);
  if (process.env['NIGHTPROOF_GENERATION_CHILD'] === '1')
    throw new Error('Recursive NightProof execution is forbidden');
  const sourceDirectory = canonicalPath(
    options.test?.sourceDirectory ?? join(PROJECT_ROOT, 'samples/eligibility'),
  );
  const dataDir = canonicalPath(options.dataDir);
  const directory = canonicalPath(join(dataDir, 'runs', options.runId));
  const within = relative(sourceDirectory, directory);
  if (
    within === '' ||
    (!within.startsWith(`..${sep}`) && within !== '..' && !within.startsWith(sep))
  ) {
    throw new Error('Evidence must not be stored inside the target sample');
  }
  if (options.requireExisting && !existsSync(join(directory, 'manifest.json')))
    throw new Error('No experiment exists for this run ID');
  return withRun(dataDir, directory, async (store) => {
    const previous = store.getRun(options.runId);
    const mode = options.test ? 'offline-fixture' : 'live';
    if (previous && (previous.mode !== mode || previous.repository.path !== sourceDirectory))
      throw new Error('Run identity mismatch');
    if (!previous) {
      const now = new Date().toISOString();
      store.createRun({
        id: options.runId,
        mode,
        status: 'pending',
        createdAt: now,
        updatedAt: now,
        repository: {
          id: 'eligibility-sample',
          path: sourceDirectory,
          language: 'python',
          isSample: true,
          revision: hash(
            readText(join(sourceDirectory, 'eligibility.py')) +
              readText(join(sourceDirectory, 'test_eligibility.py')),
          ),
        },
      });
    }
    const engine = new SampleExperiment({
      runId: options.runId,
      directory,
      sourceDirectory,
      timeoutMs: options.timeoutMs,
      store,
      testMode: Boolean(options.test),
      generator: options.test?.generator ?? generateWithTirion,
    });
    if (existsSync(join(directory, 'manifest.json'))) engine.manifest();
    if (alreadySucceeded(store, options.runId, EXPERIMENT_VERSION))
      return {
        runId: options.runId,
        status: 'succeeded',
        resumed: true,
        directory,
        verification: readVerifiedResult(directory, options.runId),
      };
    if (options.retryPreflight) recoverStoragePreflight(directory);
    const status = await runDurableWorkflow({
      runId: options.runId,
      directory,
      store,
      mode,
      id: 'nightproof-sample-boundary-v1',
      name: 'Plan, write with Tirion, verify independently',
      version: EXPERIMENT_VERSION,
      roles: [
        {
          id: 'planner',
          tool: 'nightproof_plan',
          description: 'Select one AST-validated boundary mutation and measure existing tests.',
          execute: () => engine.plan(),
        },
        {
          id: 'writer',
          tool: 'nightproof_write',
          description:
            'Request one missing test from the restricted Tirion CLI, never a fixture in live mode.',
          execute: () => engine.writeTest(),
        },
        {
          id: 'verifier',
          tool: 'nightproof_verify',
          description: 'Decide correctness only from independent structured pytest evidence.',
          execute: () => engine.verify(),
        },
      ],
      finalCheck: () => engine.manifest(),
      pauseAfter: options.pauseAfter,
      onCheckpoint: options.onCheckpoint,
    });
    return {
      runId: options.runId,
      status,
      resumed: Boolean(previous),
      directory,
      verification:
        status === 'succeeded'
          ? readJson(join(directory, 'verification.json'), verificationSchema)
          : null,
    };
  });
}
