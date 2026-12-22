import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import type { Checkpoint, ExecutionEvent, Experiment, Run } from '../../src/domain/models.js';

export const now = '2026-01-01T00:00:00.000Z';
export function temporaryDirectory(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'nightproof-test-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}
export function sampleRun(id = 'run-1'): Run {
  return {
    id,
    mode: 'offline-fixture',
    status: 'pending',
    createdAt: now,
    updatedAt: now,
    repository: {
      id: 'sample',
      path: 'samples/eligibility',
      revision: 'fixture-v1',
      language: 'python',
      isSample: true,
    },
  };
}
export function experiment(runId = 'run-1'): Experiment {
  return {
    id: 'experiment-1',
    runId,
    status: 'pending',
    attempts: 0,
    result: null,
    mutation: {
      id: 'mutation-1',
      file: 'eligibility.py',
      line: 9,
      operator: 'boundary',
      original: '>=',
      replacement: '>',
      fingerprint: 'fixture-boundary-v1',
      status: 'pending',
    },
    createdAt: now,
    updatedAt: now,
  };
}
export function progress(
  id = 'checkpoint-1',
  runId = 'run-1',
): [Omit<Checkpoint, 'sequence'>, ExecutionEvent] {
  return [
    { id, runId, workflowVersion: 'test-v1', snapshot: { step: 'analysed' }, createdAt: now },
    {
      id: `event-${id}`,
      runId,
      timestamp: now,
      kind: 'workflow.checkpointed',
      role: null,
      evidence: {},
    },
  ];
}
