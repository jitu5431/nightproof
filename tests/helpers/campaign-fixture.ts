import { existsSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import type { CampaignSetup } from '../../src/campaign/campaign.js';
import { campaignConfigSchema, type CampaignConfig } from '../../src/campaign/config.js';
import { ownIdentity, useProcessReader } from '../../src/campaign/processes.js';
import type { CampaignRuntime } from '../../src/campaign/supervisor.js';
import { atomicWrite, canonicalPath, readJson, writeJson } from '../../src/evidence/files.js';
import { PYTHON } from '../../src/experiment/python.js';
import type { PromptGenerator } from '../../src/integrations/tirion.js';
import { PinnedTarget } from '../../src/target/checkout.js';
import { targetConfigSchema, type TargetConfig } from '../../src/target/config.js';
import { fixtureSandbox, targetFixture } from './target-fixture.js';

/** Whether process information can be read here. NightProof itself only ever uses `/bin/ps`. */
export let systemReader = true;
export const processesReadable = ((): boolean => {
  const works = (): boolean => {
    try {
      return ownIdentity().pid === process.pid;
    } catch {
      return false;
    }
  };
  if (works()) return true;
  systemReader = false;
  // A coding agent's sandbox refuses the system's setuid `ps`, but may offer its own.
  useProcessReader('ps', { ...process.env, LC_ALL: 'C', TZ: 'UTC' });
  return works();
})();

/** Mutating the inner step makes `countdown` loop until its test is stopped. */
export const LOOPS = `def countdown(n):
    while n > 0:
        n = n - 1
    return n


def both(a, b):
    return a > 0 and b > 0
`;
export const LOOPS_TESTS = `from mini.limits import both, countdown


def test_countdown():
    assert countdown(3) == 0


def test_both():
    assert both(1, 1) is True
    assert both(-1, 1) is False
`;

export const HOLD_POINTS = ['experiment', 'generation', 'between', 'close'] as const;
export type HoldPoint = (typeof HOLD_POINTS)[number];
const fixtureSchema = z.object({
  dataDir: z.string(),
  config: campaignConfigSchema,
  targets: z.record(z.string(), targetConfigSchema),
  /** Stop once at this point, forever, so that a test can kill the process there. */
  hold: z.enum(HOLD_POINTS).nullable(),
  /** Fail once at this point instead. */
  crash: z.boolean(),
  restarts: z.object({ delayMs: z.number(), perHour: z.number(), total: z.number() }),
  waits: z.object({ selfExitMs: z.number(), generationExitMs: z.number(), graceMs: z.number() }),
  preflightPasses: z.boolean(),
});
export type CampaignFixture = z.infer<typeof fixtureSchema>;

export function campaignConfig(
  targets: string[],
  change: Partial<CampaignConfig> = {},
): CampaignConfig {
  const [insert = ''] = targets.slice(-1);
  const alternate = targets.length > 1 ? targets.slice(0, -1) : targets;
  return campaignConfigSchema.parse({
    version: 1,
    id: 'demo-001',
    windowMinutes: 10,
    batchSize: 4,
    maxCallsPerHour: 20,
    maxCallsTotal: 3,
    maxAttempts: 2,
    backoffMs: 60000,
    maxBackoffMs: 60000,
    thresholdSet: 'rehearsal',
    targets,
    ordering: { alternate, insert: targets.length > 1 ? insert : null, insertEvery: 2 },
    sonar: { mode: 'gate-fallback', projectKey: 'fixture' },
    benchmarks: {},
    disclosures: [],
    ...change,
  });
}

/** Targets, data directory and a file from which a separate process rebuilds the same campaign. */
export async function campaignFixture(
  root: string,
  options: {
    targets?: string[];
    source?: string;
    tests?: string;
    target?: Partial<TargetConfig>;
    config?: Partial<CampaignConfig>;
  } & Partial<
    Pick<CampaignFixture, 'hold' | 'crash' | 'restarts' | 'waits' | 'preflightPasses'>
  > = {},
): Promise<{ path: string; fixture: CampaignFixture }> {
  const { targets: ids = ['mini'], source, tests, target, config, ...rest } = options;
  const dataDir = join(root, 'data');
  mkdirSync(dataDir, { recursive: true });
  const targets: Record<string, TargetConfig> = {};
  for (const [index, id] of ids.entries()) {
    const directory = join(root, id);
    mkdirSync(directory);
    // The per-test limit is part of a mutant's ID, which keeps the fixture targets apart.
    const made: TargetConfig = {
      ...targetFixture(directory, tests ?? LOOPS_TESTS, source ?? LOOPS),
      id,
      investigations: [],
      perTestTimeoutMs: 3000 + index,
      caseTimeoutMs: 30000,
      ...target,
    };
    targets[id] = made;
    await new PinnedTarget(made, dataDir, PYTHON).setup('/usr/bin:/bin');
  }
  const fixture: CampaignFixture = {
    dataDir: canonicalPath(dataDir),
    config: campaignConfig(ids, config),
    targets,
    hold: null,
    crash: false,
    restarts: { delayMs: 100, perHour: 5, total: 10 },
    waits: { selfExitMs: 5000, generationExitMs: 5000, graceMs: 1500 },
    preflightPasses: true,
    ...rest,
  };
  const path = join(root, 'fixture.json');
  writeJson(path, fixture);
  return { path, fixture };
}

/** A reply that never passes, so that every survivor uses both of its attempts. */
export const USELESS_TEST =
  'from mini.limits import both\n\n\ndef test_nothing():\n    assert both(1, 1)\n';

export const offlineGenerator =
  (hold: () => Promise<void> = () => Promise.resolve()): PromptGenerator =>
  async ({ directory }) => {
    const startedAt = new Date().toISOString();
    writeJson(join(directory, 'generation.started.json'), { startedAt });
    await hold();
    writeJson(join(directory, 'generation.command.json'), {
      command: ['fixture-only'],
      cwd: directory,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: 1,
      exitCode: 0,
      signal: null,
      timedOut: false,
      outputLimitExceeded: false,
      spawnError: null,
      stdout: '',
      stderr: '',
    });
    return { source: USELESS_TEST, origin: 'test-fixture', usage: {} };
  };

export const holdMarker = (path: string): string => `${path}.held`;

export function fixtureRuntime(path: string): CampaignRuntime {
  const fixture = readJson(path, fixtureSchema);
  const { dataDir, config, targets, hold, crash, restarts, waits } = fixture;
  const stopAt = async (point: HoldPoint): Promise<void> => {
    const marker = holdMarker(path);
    if (hold !== point || existsSync(marker)) return;
    atomicWrite(marker, String(process.pid));
    if (crash) throw new Error('Scripted crash');
    await new Promise<void>(() => {
      setInterval(() => undefined, 1000);
    });
  };
  let experiments = 0;
  const setup: CampaignSetup = {
    dataDir,
    config,
    commit: 'fixture-commit',
    checkSonar: () => Promise.resolve('fixture'),
    test: {
      targets,
      python: PYTHON,
      sandbox: fixtureSandbox(dataDir),
      generator: offlineGenerator(() => stopAt('generation')),
      onStarted: async () => {
        if (++experiments === 2) await stopAt('experiment');
      },
      onBatchEnd: () => stopAt('between'),
      onClose: () => stopAt('close'),
    },
  };
  return {
    setup,
    restarts,
    lock: { waits },
    preflight: (_excludeFrom, log) => {
      const check = { check: 'fixture', passed: fixture.preflightPasses, detail: 'fixture' };
      log('preflight-check', check);
      return Promise.resolve({
        campaignId: config.id,
        commit: setup.commit,
        passed: fixture.preflightPasses,
        checks: [check],
        queue: null,
        prioritisation: null,
        capacity: null,
        disclosures: [],
      });
    },
    childCommand: [
      process.execPath,
      '--import',
      'tsx',
      resolve('tests/helpers/campaign-worker.ts'),
      path,
      'resume',
    ],
  };
}
