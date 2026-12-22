import { agent } from '@future-agi/omega-sdk';
import { InMemoryMemoryStore } from '@future-agi/omega-memory';
import { AgentWorkflowRunner } from '@future-agi/omega-core/workflow';
import { OmegaRuntime, ProviderRegistry } from '@future-agi/omega-core';
import { defineWorkflow, inputStep, agentStep, outputStep } from '@future-agi/omega-core/framework';
import { scriptedModel } from '@future-agi/omega-core/testing';
import { omegaCheckpointSchema } from './checkpoints.js';
import { jsonObjectSchema, type Run } from '../domain/models.js';
import type { StateStore } from '../persistence/store.js';

export const WORKFLOW_VERSION = 'nightproof-foundation-v1/omega-1.9.0';
export const FIXTURE_ANALYSIS =
  'OFFLINE FIXTURE: minimum age 18; initial test ages 15 and 20; age 18 is not covered.';

export interface FoundationOptions {
  pauseAfterAnalysis?: boolean;
  /** Test/embedding hook, called only after the durable transaction commits. */
  onCheckpoint?: (completedNodeIds: readonly string[]) => void | Promise<void>;
}

export interface FoundationOutcome {
  status: Run['status'];
  mode: 'offline-fixture';
  resumed: boolean;
  modelCalls: number;
  checkpointSequence: number;
}

/** Real Omega orchestration with explicitly scripted, non-AI fixture responses. */
export async function runFoundation(
  store: StateStore,
  runId: string,
  options: FoundationOptions = {},
): Promise<FoundationOutcome> {
  const run = store.getRun(runId);
  if (!run || run.mode !== 'offline-fixture' || !run.repository.isSample) {
    throw new Error('Foundation only accepts an existing offline sample run');
  }
  const saved = store.latestCheckpoint(runId);
  if (saved && saved.workflowVersion !== WORKFLOW_VERSION)
    throw new Error('Incompatible workflow version');
  const checkpoint = saved ? omegaCheckpointSchema.parse(saved.snapshot) : undefined;
  if (run.status === 'succeeded') {
    if (checkpoint?.phase !== 'finished')
      throw new Error('Succeeded run has no finished checkpoint');
    return {
      status: 'succeeded',
      mode: 'offline-fixture',
      resumed: true,
      modelCalls: 0,
      checkpointSequence: saved?.sequence ?? 0,
    };
  }

  const analystModel = scriptedModel({ id: 'fixture-analyst', turns: [FIXTURE_ANALYSIS] });
  const reviewerModel = scriptedModel({
    id: 'fixture-reviewer',
    turns: [
      (request) => {
        // This assertion verifies Omega's handoff, not Python correctness or mutation detection.
        const userMessages = request.messages.filter((message) => message.role === 'user');
        if (!JSON.stringify(userMessages).includes(FIXTURE_ANALYSIS))
          throw new Error('Missing analyst handoff');
        return 'OFFLINE FIXTURE REVIEW: received analyst evidence. Boundary test at 18 is a candidate, not a verified improvement.';
      },
    ],
  });
  const analyst = agent({
    id: 'repository-analysis',
    name: 'Repository Analysis Role (fixture)',
    instructions:
      'Describe the supplied sample fixture facts. Never claim repository discovery or test execution.',
    model: analystModel.id,
    tools: [],
    memory: 'off',
    learning: 'off',
  });
  const reviewer = agent({
    id: 'independent-review',
    name: 'Independent Review Role (fixture)',
    instructions:
      'Review the analyst handoff. This fixture is not an independent test-verification result.',
    model: reviewerModel.id,
    tools: [],
    memory: 'off',
    learning: 'off',
  });
  const workflow = defineWorkflow({
    id: 'nightproof-foundation-v1',
    name: 'NightProof offline foundation',
    steps: [
      inputStep(),
      agentStep('analyse', analyst, { inputFrom: 'input', config: { timeoutMs: 10000 } }),
      agentStep('review', reviewer, {
        inputFrom: 'nodes.analyse.content',
        config: { timeoutMs: 10000 },
      }),
      outputStep('result', { inputFrom: 'nodes.review.content' }),
    ],
  }).workflow;
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(analystModel).register(reviewerModel),
    memory: new InMemoryMemoryStore(),
    autoTracing: false,
    maxTurns: 1,
    modelRetry: false,
  });
  const drain = new AbortController();
  const runner = new AgentWorkflowRunner({
    runtime,
    agents: [analyst.spec, reviewer.spec],
    maxConcurrency: 1,
    maxSupersteps: 8,
    onEvent: async (event) => {
      if (event.kind !== 'workflow.checkpointed' || !event.checkpoint) return;
      const current = event.checkpoint;
      store.recordProgress(
        {
          id: current.id,
          runId,
          workflowVersion: WORKFLOW_VERSION,
          snapshot: jsonObjectSchema.parse(current),
          createdAt: current.createdAt,
        },
        {
          id: `event-${current.id}`,
          runId,
          kind: event.kind,
          timestamp: event.timestamp,
          role: null,
          evidence: {
            omegaRunId: event.workflowRunId,
            phase: current.phase,
            completedNodeIds: [...current.completedNodeIds],
            mode: 'offline-fixture',
          },
        },
      );
      await options.onCheckpoint?.(current.completedNodeIds);
      if (options.pauseAfterAnalysis && current.completedNodeIds.includes('analyse')) drain.abort();
    },
  });
  store.setRunStatus(runId, 'running');
  try {
    const input = {
      input: 'OFFLINE SAMPLE FIXTURE: eligibility minimum 18, initial tests at 15 and 20.',
      drain: drain.signal,
    };
    const result = checkpoint
      ? await runner.resume(workflow, input, { checkpoint })
      : await runner.run(workflow, input);
    const status =
      result.status === 'succeeded'
        ? 'succeeded'
        : result.status === 'waiting'
          ? 'paused'
          : 'failed';
    store.setRunStatus(runId, status);
    if (status === 'failed')
      throw new Error('Omega foundation workflow failed; inspect local checkpoints');
    return {
      status,
      mode: 'offline-fixture',
      resumed: Boolean(saved),
      modelCalls: analystModel.calls + reviewerModel.calls,
      checkpointSequence: store.latestCheckpoint(runId)?.sequence ?? 0,
    };
  } catch (error) {
    if (store.getRun(runId)?.status === 'running') store.setRunStatus(runId, 'failed');
    throw error;
  }
}
