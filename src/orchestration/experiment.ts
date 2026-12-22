import { existsSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  FileOmegaDurableTaskJournalStore,
} from '@future-agi/omega-core';
import { tool } from '@future-agi/omega-sdk';
import { InMemoryMemoryStore } from '@future-agi/omega-memory';
import { AgentWorkflowRunner } from '@future-agi/omega-core/workflow';
import { defineWorkflow, inputStep, outputStep, toolStep } from '@future-agi/omega-core/framework';
import {
  acquireRunLock,
  assertRunId,
  canonicalPath,
  hash,
  readJson,
  readText,
  writeJson,
} from '../evidence/files.js';
import { jsonObjectSchema } from '../domain/models.js';
import {
  EXPERIMENT_VERSION,
  verificationSchema,
  type Verification,
} from '../experiment/contracts.js';
import { SampleExperiment, readVerifiedResult } from '../experiment/engine.js';
import { PROJECT_ROOT } from '../experiment/python.js';
import { sanitizeText } from '../execution/process.js';
import {
  generateWithTirion,
  recoverStoragePreflight,
  type TestGenerator,
} from '../integrations/tirion.js';
import { StateStore } from '../persistence/store.js';
import { omegaCheckpointSchema } from './checkpoints.js';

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
  const release = acquireRunLock(directory);
  const store = (() => {
    try {
      return new StateStore(join(dataDir, 'state.sqlite'));
    } catch (error) {
      release();
      throw error;
    }
  })();
  try {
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
    const saved = store.latestCheckpoint(options.runId);
    if (saved && saved.workflowVersion !== EXPERIMENT_VERSION)
      throw new Error('Incompatible experiment checkpoint');
    const checkpoint = saved ? omegaCheckpointSchema.parse(saved.snapshot) : undefined;
    if (previous?.status === 'succeeded') {
      if (checkpoint?.phase !== 'finished')
        throw new Error('Successful run lacks a finished checkpoint');
      return {
        runId: options.runId,
        status: 'succeeded',
        resumed: true,
        directory,
        verification: readVerifiedResult(directory, options.runId),
      };
    }
    if (options.retryPreflight) recoverStoragePreflight(directory);
    let failure: string | undefined;
    const guard = async <T>(role: string, operation: () => Promise<T>): Promise<T> => {
      try {
        return await operation();
      } catch (error) {
        failure = sanitizeText(error instanceof Error ? error.message : 'Unknown role failure');
        writeJson(join(directory, 'failure.json'), {
          role,
          message: failure,
          timestamp: new Date().toISOString(),
        });
        throw error;
      }
    };
    const planner = tool({
      name: 'nightproof_plan',
      description: 'Select one AST-validated boundary mutation and measure existing tests.',
      annotations: { idempotent: true, risk: 'low' },
      execute: () => guard('planner', () => engine.plan()),
    });
    const writer = tool({
      name: 'nightproof_write',
      description:
        'Request one missing test from the restricted Tirion CLI, never a fixture in live mode.',
      annotations: { idempotent: true, risk: 'low' },
      execute: () => guard('writer', () => engine.writeTest()),
    });
    const verifier = tool({
      name: 'nightproof_verify',
      description: 'Decide correctness only from independent structured pytest evidence.',
      annotations: { idempotent: true, risk: 'low' },
      execute: () => guard('verifier', () => engine.verify()),
    });
    const tools = new ToolRegistry().register(planner).register(writer).register(verifier);
    const journal = {
      runId: options.runId,
      store: new FileOmegaDurableTaskJournalStore(join(directory, 'omega-journal.jsonl')),
    };
    const runtime = new OmegaRuntime({
      providers: new ProviderRegistry(),
      tools,
      memory: new InMemoryMemoryStore(),
      autoTracing: false,
      maxTurns: 1,
      modelRetry: false,
      journal,
    });
    const workflow = defineWorkflow({
      id: 'nightproof-sample-boundary-v1',
      name: 'Plan, write with Tirion, verify independently',
      steps: [
        inputStep(),
        toolStep('planner', planner, { input: {} }),
        toolStep('writer', writer, { inputFrom: 'nodes.planner' }),
        toolStep('verifier', verifier, { inputFrom: 'nodes.writer' }),
        outputStep('result', { inputFrom: 'nodes.verifier' }),
      ],
    }).workflow;
    const drain = new AbortController();
    const runner = new AgentWorkflowRunner({
      runtime,
      journal,
      maxConcurrency: 1,
      maxSupersteps: 8,
      onEvent: async (event) => {
        if (event.kind !== 'workflow.checkpointed' || !event.checkpoint) return;
        const current = event.checkpoint;
        store.recordProgress(
          {
            id: current.id,
            runId: options.runId,
            workflowVersion: EXPERIMENT_VERSION,
            snapshot: jsonObjectSchema.parse(current),
            createdAt: current.createdAt,
          },
          {
            id: `event-${current.id}`,
            runId: options.runId,
            kind: event.kind,
            timestamp: event.timestamp,
            role: current.completedNodeIds.at(-1) ?? null,
            evidence: {
              omegaRunId: event.workflowRunId,
              phase: current.phase,
              completedNodeIds: [...current.completedNodeIds],
              mode,
            },
          },
        );
        await options.onCheckpoint?.(current.completedNodeIds);
        if (options.pauseAfter && current.completedNodeIds.includes(options.pauseAfter))
          drain.abort();
      },
    });
    store.setRunStatus(options.runId, 'running');
    try {
      const input = { input: { runId: options.runId }, drain: drain.signal };
      const result = checkpoint
        ? await runner.resume(workflow, input, { checkpoint })
        : await runner.run(workflow, input);
      if (result.status !== 'succeeded' && result.status !== 'waiting')
        throw new Error(failure ?? 'Omega workflow failed; inspect checkpoints and failure.json');
      const status = result.status === 'waiting' ? 'paused' : 'succeeded';
      engine.manifest();
      store.setRunStatus(options.runId, status);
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
    } catch (error) {
      if (store.getRun(options.runId)?.status === 'running')
        store.setRunStatus(options.runId, 'failed');
      for (const experiment of store.listExperiments(options.runId)) {
        if (experiment.status !== 'completed')
          store.saveExperiment({
            ...experiment,
            status: 'failed',
            updatedAt: new Date().toISOString(),
          });
      }
      throw error;
    }
  } finally {
    store.close();
    release();
  }
}
