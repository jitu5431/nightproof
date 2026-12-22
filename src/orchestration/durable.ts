import { join } from 'node:path';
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
import { acquireRunLock, writeJson } from '../evidence/files.js';
import { jsonObjectSchema, type JsonObject, type Run } from '../domain/models.js';
import { sanitizeText } from '../execution/process.js';
import { StateStore } from '../persistence/store.js';
import { omegaCheckpointSchema } from './checkpoints.js';

/** Own the run's lock and state for one invocation. */
export async function withRun<T>(
  dataDir: string,
  directory: string,
  operation: (store: StateStore) => Promise<T>,
): Promise<T> {
  const release = acquireRunLock(directory);
  try {
    const store = new StateStore(join(dataDir, 'state.sqlite'));
    try {
      return await operation(store);
    } finally {
      store.close();
    }
  } finally {
    release();
  }
}

/** One graph node: a deterministic service, or the writer that calls Tirion. */
export interface DurableRole {
  id: string;
  tool: string;
  description: string;
  execute: () => Promise<unknown>;
}
export interface DurableWorkflow {
  runId: string;
  directory: string;
  store: StateStore;
  mode: Run['mode'];
  id: string;
  name: string;
  version: string;
  /** Executed in this order, each after the previous role's checkpoint. */
  roles: readonly DurableRole[];
  /** Final integrity check before the run is marked paused or succeeded. */
  finalCheck: () => unknown;
  pauseAfter?: string | undefined;
  onCheckpoint?: ((completed: readonly string[]) => void | Promise<void>) | undefined;
}

function savedCheckpoint(store: StateStore, runId: string, version: string) {
  const saved = store.latestCheckpoint(runId);
  if (saved && saved.workflowVersion !== version)
    throw new Error('Incompatible experiment checkpoint');
  return saved ? omegaCheckpointSchema.parse(saved.snapshot) : undefined;
}

/** Whether the run already finished; a success without its final checkpoint is refused. */
export function alreadySucceeded(store: StateStore, runId: string, version: string): boolean {
  const checkpoint = savedCheckpoint(store, runId, version);
  if (store.getRun(runId)?.status !== 'succeeded') return false;
  if (checkpoint?.phase !== 'finished')
    throw new Error('Successful run lacks a finished checkpoint');
  return true;
}

/** Run or resume a sequential Omega graph with SQLite checkpoints and a tool journal. */
export async function runDurableWorkflow(plan: DurableWorkflow): Promise<'paused' | 'succeeded'> {
  const { runId, directory, store, mode, version } = plan;
  const checkpoint = savedCheckpoint(store, runId, version);
  let failure: string | undefined;
  const guard = async (role: DurableRole): Promise<JsonObject> => {
    try {
      return jsonObjectSchema.parse(await role.execute());
    } catch (error) {
      failure = sanitizeText(error instanceof Error ? error.message : 'Unknown role failure');
      writeJson(join(directory, 'failure.json'), {
        role: role.id,
        message: failure,
        timestamp: new Date().toISOString(),
      });
      throw error;
    }
  };
  const tools = new ToolRegistry();
  const steps = plan.roles.map((role, index) => {
    const node = tool({
      name: role.tool,
      description: role.description,
      annotations: { idempotent: true, risk: 'low' },
      execute: () => guard(role),
    });
    tools.register(node);
    const previous = plan.roles[index - 1];
    return toolStep(
      role.id,
      node,
      previous ? { inputFrom: `nodes.${previous.id}` } : { input: {} },
    );
  });
  const journal = {
    runId,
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
  const last = plan.roles.at(-1);
  if (!last) throw new Error('A workflow needs at least one role');
  const workflow = defineWorkflow({
    id: plan.id,
    name: plan.name,
    steps: [inputStep(), ...steps, outputStep('result', { inputFrom: `nodes.${last.id}` })],
  }).workflow;
  const drain = new AbortController();
  const runner = new AgentWorkflowRunner({
    runtime,
    journal,
    maxConcurrency: 1,
    maxSupersteps: plan.roles.length + 5,
    onEvent: async (event) => {
      if (event.kind !== 'workflow.checkpointed' || !event.checkpoint) return;
      const current = event.checkpoint;
      store.recordProgress(
        {
          id: current.id,
          runId,
          workflowVersion: version,
          snapshot: jsonObjectSchema.parse(current),
          createdAt: current.createdAt,
        },
        {
          id: `event-${current.id}`,
          runId,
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
      await plan.onCheckpoint?.(current.completedNodeIds);
      if (plan.pauseAfter && current.completedNodeIds.includes(plan.pauseAfter)) drain.abort();
    },
  });
  store.setRunStatus(runId, 'running');
  try {
    const input = { input: { runId }, drain: drain.signal };
    const result = checkpoint
      ? await runner.resume(workflow, input, { checkpoint })
      : await runner.run(workflow, input);
    if (result.status !== 'succeeded' && result.status !== 'waiting')
      throw new Error(failure ?? 'Omega workflow failed; inspect checkpoints and failure.json');
    const status = result.status === 'waiting' ? 'paused' : 'succeeded';
    plan.finalCheck();
    store.setRunStatus(runId, status);
    return status;
  } catch (error) {
    if (store.getRun(runId)?.status === 'running') store.setRunStatus(runId, 'failed');
    for (const experiment of store.listExperiments(runId)) {
      if (experiment.status !== 'completed')
        store.saveExperiment({
          ...experiment,
          status: 'failed',
          updatedAt: new Date().toISOString(),
        });
    }
    throw error;
  }
}
