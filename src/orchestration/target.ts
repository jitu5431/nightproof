import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { assertRunId, canonicalPath, readJson } from '../evidence/files.js';
import { recoverStoragePreflight, tirionPrompt } from '../integrations/tirion.js';
import type { PromptGenerator } from '../integrations/tirion.js';
import { defaultSandbox, type SandboxPolicy } from '../execution/sandbox.js';
import { checkConsistency } from '../target/consistency.js';
import { PinnedTarget } from '../target/checkout.js';
import { loadTargetConfig, type TargetConfig } from '../target/config.js';
import {
  TARGET_VERSION,
  targetManifestSchema,
  targetSummarySchema,
  type TargetRequest,
  type TargetSummary,
} from '../target/contracts.js';
import { TargetExperiments } from '../target/engine.js';
import type { CampaignHooks } from '../target/hooks.js';
import { preserveInterrupted } from '../target/interrupted.js';
import { alreadySucceeded, runDurableWorkflow, withRun, type DurableRole } from './durable.js';

export interface TargetRunOptions {
  runId: string;
  dataDir: string;
  /** Start a new run. Without it, an existing run is resumed. */
  start?: { target: string; request: TargetRequest };
  retryPreflight?: boolean;
  /** Set only by a campaign, for one of its batches. */
  campaign?: CampaignHooks | undefined;
  /** Give the deferred survivors of a finished batch to Tirion again. */
  sweep?: boolean | undefined;
  /** Deterministic test-only hooks; the CLI never supplies a substitute target or generator. */
  test?: {
    config: TargetConfig;
    python: string;
    generator: PromptGenerator;
    /** Null runs the bundled fixture unconfined, on systems without the sandbox. */
    sandbox: SandboxPolicy | null;
    onStarted?: (experimentId: string) => void | Promise<void>;
  };
}
export interface TargetRunOutcome {
  runId: string;
  directory: string;
  resumed: boolean;
  consistency: ReturnType<typeof checkConsistency>;
  summary: TargetSummary;
}

function roles(engine: TargetExperiments, attempts: number): DurableRole[] {
  const generation = Array.from({ length: attempts }, (_, index) => index + 1).flatMap(
    (attempt): DurableRole[] => [
      {
        id: `writer-${String(attempt)}`,
        tool: `nightproof_write_${String(attempt)}`,
        description: 'Ask the restricted Tirion CLI for a test of each unresolved survivor.',
        execute: () => engine.write(attempt),
      },
      {
        id: `verifier-${String(attempt)}`,
        tool: `nightproof_verify_${String(attempt)}`,
        description: 'Accept or reject each generated test from pytest evidence only.',
        execute: () => engine.verify(attempt),
      },
    ],
  );
  return [
    {
      id: 'planner',
      tool: 'nightproof_plan',
      description: 'Verify the pin, prove a stable baseline and select AST-located mutants.',
      execute: () => engine.plan(),
    },
    {
      id: 'runner',
      tool: 'nightproof_execute',
      description: 'Run each mutant against the existing suite in a disposable copy.',
      execute: () => engine.execute(),
    },
    ...generation,
    {
      id: 'remeasure',
      tool: 'nightproof_remeasure',
      description: 'Re-run earlier survivors against the suite plus every accepted test.',
      execute: () => engine.remeasure(),
    },
    {
      id: 'deferred',
      tool: 'nightproof_retry_deferred',
      description: 'Retry survivors deferred by quota, after its reset time or a bounded backoff.',
      execute: () => engine.retryDeferred(),
    },
    {
      id: 'final-remeasure',
      tool: 'nightproof_final_remeasure',
      description: 'Repeat the before/after stage only if deferred work added accepted tests.',
      execute: () => engine.remeasure(),
    },
  ];
}

export async function runTarget(options: TargetRunOptions): Promise<TargetRunOutcome> {
  const { runId, start, test } = options;
  assertRunId(runId);
  if (process.env['NIGHTPROOF_GENERATION_CHILD'] === '1')
    throw new Error('Recursive NightProof execution is forbidden');
  const dataDir = canonicalPath(options.dataDir);
  const directory = join(dataDir, 'runs', runId);
  // A run killed before its plan was written has nothing to resume, so it is started again.
  if (Boolean(start) === existsSync(join(directory, 'manifest.json')))
    throw new Error(start ? 'This run ID already exists; resume it' : 'No such run');
  return withRun(dataDir, directory, async (store) => {
    const previous = store.getRun(runId);
    const id = start?.target ?? previous?.repository.id;
    if (id === undefined) throw new Error('No such run');
    const target = new PinnedTarget(test?.config ?? loadTargetConfig(id), dataDir, test?.python);
    const { config } = target;
    const mode = test ? 'offline-fixture' : 'live';
    if (previous && (previous.mode !== mode || previous.repository.revision !== config.commit))
      throw new Error('Run identity mismatch');
    if (!previous) {
      const now = new Date().toISOString();
      store.createRun({
        id: runId,
        mode,
        status: 'pending',
        createdAt: now,
        updatedAt: now,
        repository: {
          id: config.id,
          path: config.repository,
          revision: config.commit,
          language: 'python',
          isSample: false,
        },
      });
    }
    const finished = alreadySucceeded(store, runId, TARGET_VERSION);
    if (!finished || options.sweep) {
      // Only what a killed invocation left behind; the run lock excludes any other owner.
      const interrupted = preserveInterrupted(directory);
      if (interrupted)
        options.campaign?.observe('interruption-preserved', { batchId: runId, ...interrupted });
      await target.verify();
      const engine = new TargetExperiments({
        runId,
        directory,
        target,
        environment: await target.environment(),
        store,
        sandbox: test ? test.sandbox : defaultSandbox(dataDir),
        generator: test?.generator ?? tirionPrompt(undefined, config.model),
        testMode: Boolean(test),
        request: start?.request ?? previousRequest(directory),
        onStarted: test?.onStarted,
        campaign: options.campaign,
      });
      if (options.retryPreflight) retryPreflight(engine, directory);
      if (finished) {
        await engine.sweep();
        engine.finish();
      } else
        await runDurableWorkflow({
          runId,
          directory,
          store,
          mode,
          id: 'nightproof-pinned-target-v2',
          name: 'Plan, execute, write with Tirion, verify independently',
          version: TARGET_VERSION,
          roles: roles(engine, config.maxAttempts),
          finalCheck: () => {
            engine.finish();
            checkConsistency(store, directory, runId);
          },
        });
    }
    return {
      runId,
      directory,
      resumed: Boolean(previous),
      consistency: checkConsistency(store, directory, runId),
      summary: readJson(join(directory, 'summary.json'), targetSummarySchema),
    };
  });
}

function previousRequest(directory: string): TargetRequest | undefined {
  const path = join(directory, 'manifest.json');
  return existsSync(path) ? readJson(path, targetManifestSchema).request : undefined;
}

/** Archive proven zero-step storage failures; quota refusals are deferred automatically. */
function retryPreflight(engine: TargetExperiments, directory: string): void {
  for (const call of engine.modelCalls().filter((item) => item.outcome === 'failed'))
    recoverStoragePreflight(
      join(directory, 'experiments', call.mutantId, `attempt-${String(call.attempt)}`),
    );
}
