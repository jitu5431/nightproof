import { existsSync, mkdirSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { runCommand } from '../execution/process.js';
import { defaultSandbox } from '../execution/sandbox.js';
import { PROJECT_ROOT } from '../experiment/python.js';
import { canonicalPath } from '../evidence/files.js';
import type { PinnedTarget } from '../target/checkout.js';
import type { Enumeration } from '../target/hooks.js';
import { pinnedSources } from '../target/enumeration.js';
import { proveSandbox } from '../target/proof.js';
import { campaignDirectory, targetOf, type CampaignSetup } from './campaign.js';
import { LIMITATIONS, loadBenchmarks, projectCapacity, type Capacity } from './capacity.js';
import { requiredThresholdSet } from './config.js';
import type { LogEvent } from './events.js';
import { planOrder, type Decisions } from './prioritise.js';
import { buildQueue, collectExclusions, prepareEnumeration, type Queue } from './queue.js';
import { SONAR_API } from './sonar.js';

const REPOSITORY = 'jitu5431/nightproof';
export const NIGHTPROOF_PROJECT = 'jitu5431_nightproof';
const MINIMUM_FREE_BYTES = 10 * 1024 ** 3;

/** Everything the preflight learns from outside, so that each refusal can be tested. */
export interface Probes {
  /** Standard output, or a rejection when the command fails. */
  run: (command: string, args: string[]) => Promise<string>;
  json: (url: string) => Promise<unknown>;
  freeBytes: (path: string) => number;
  exists: (path: string) => boolean;
  checkTarget: (target: PinnedTarget, workDirectory: string) => Promise<string>;
  proveSandbox: (target: PinnedTarget, directory: string, dataDir: string) => Promise<string>;
}

async function runProbe(command: string, args: string[]): Promise<string> {
  const { PATH, HOME, USER } = process.env;
  const result = await runCommand({
    command,
    args,
    cwd: PROJECT_ROOT,
    env: { PATH, HOME, USER, GIT_TERMINAL_PROMPT: '0', DO_NOT_TRACK: '1' },
    timeoutMs: 60000,
  });
  if (result.exitCode !== 0)
    throw new Error(`${command} ${args[0] ?? ''} failed: ${result.stderr.slice(0, 300)}`);
  return result.stdout.trim();
}
export async function fetchText(url: string): Promise<string> {
  const response = await fetch(url, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${String(response.status)}`);
  return response.text();
}
export async function fetchJson(url: string): Promise<unknown> {
  return JSON.parse(await fetchText(url)) as unknown;
}

export const liveProbes: Probes = {
  run: runProbe,
  json: fetchJson,
  freeBytes: (path) => {
    const { bavail, bsize } = statfsSync(path);
    return bavail * bsize;
  },
  exists: existsSync,
  checkTarget: async (target, workDirectory) => {
    await target.verify();
    await pinnedSources(target, workDirectory);
    const { packages, python } = await target.environment();
    return `commit ${target.config.commit}, licence hash and ${String(packages.length)} packages on ${python}`;
  },
  proveSandbox: async (target, directory, dataDir) => {
    const proof = await proveSandbox(target, directory, defaultSandbox(dataDir));
    const failed = proof.checks.filter((check) => !check.passed);
    if (!proof.passed)
      throw new Error(
        `${String(failed.length)} of ${String(proof.checks.length)} checks failed, first: ${failed[0]?.name.slice(0, 200) ?? 'unknown'}: ${failed[0]?.observed.slice(0, 300) ?? ''}`,
      );
    return `${String(proof.checks.length)} checks passed, including the ordinary suite`;
  },
};

const runsSchema = z.object({
  workflow_runs: z.array(
    z.object({ name: z.string(), status: z.string(), conclusion: z.string().nullable() }),
  ),
});
const analysesSchema = z.object({
  analyses: z.array(z.object({ date: z.string(), revision: z.string().optional() })),
});
const gateSchema = z.object({ projectStatus: z.object({ status: z.string() }) });

/** NightProof's own quality gate for exactly this commit. It is never evidence about a target. */
export async function checkGate(json: Probes['json'], commit: string): Promise<string> {
  const project = encodeURIComponent(NIGHTPROOF_PROJECT);
  const { analyses } = analysesSchema.parse(
    await json(`${SONAR_API}/project_analyses/search?project=${project}&ps=1`),
  );
  const revision = analyses[0]?.revision;
  if (revision !== commit)
    throw new Error(`the latest analysis is of ${revision ?? 'no revision'}, not ${commit}`);
  const { projectStatus } = gateSchema.parse(
    await json(`${SONAR_API}/qualitygates/project_status?projectKey=${project}`),
  );
  if (projectStatus.status !== 'OK') throw new Error(`quality gate is ${projectStatus.status}`);
  return `quality gate OK for ${commit}`;
}

async function checkHosted(json: Probes['json'], commit: string): Promise<string> {
  const { workflow_runs: runs } = runsSchema.parse(
    await json(`https://api.github.com/repos/${REPOSITORY}/actions/runs?head_sha=${commit}`),
  );
  if (runs.length === 0) throw new Error('no hosted CI run exists for this commit');
  const bad = runs.find((run) => run.status !== 'completed' || run.conclusion !== 'success');
  if (bad) throw new Error(`${bad.name} is ${bad.conclusion ?? bad.status}`);
  return `${String(runs.length)} hosted run(s) succeeded`;
}

const authSchema = z.object({
  data: z.object({ statuses: z.array(z.object({ provider: z.string(), status: z.string() })) }),
});
async function checkTirion(run: Probes['run']): Promise<string> {
  const version = await run('tirion', ['--version']);
  const reply = authSchema.parse(
    JSON.parse(await run('tirion', ['auth', 'status', 'claude-plan', '--json'])),
  );
  const status = reply.data.statuses.find((item) => item.provider === 'claude-plan')?.status;
  if (status !== 'ok') throw new Error(`claude-plan sign-in is ${status ?? 'missing'}`);
  return `${version}, claude-plan signed in; no model call was made`;
}

export interface PreflightReport {
  campaignId: string;
  commit: string;
  passed: boolean;
  checks: { check: string; passed: boolean; detail: string }[];
  queue:
    (Pick<Queue, 'targets' | 'exclusions'> & { batches: number; firstBatches: string[] }) | null;
  prioritisation:
    | (Pick<Decisions, 'snapshot' | 'tiers' | 'promoted' | 'demoted'> & {
        examples: Decisions['promotions'];
      })
    | null;
  capacity: Capacity | null;
  disclosures: string[];
}

/** Every check is a hard refusal, for rehearsals and qualifying campaigns alike. */
export async function preflight(
  setup: CampaignSetup,
  probes: Probes,
  excludeFrom: readonly string[],
  log: LogEvent,
): Promise<PreflightReport> {
  const { config, commit, dataDir } = setup;
  const directory = campaignDirectory(setup);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const proofs = join(directory, 'preflight', String(Date.now()));
  const checks: PreflightReport['checks'] = [];
  const check = async (name: string, verify: () => string | Promise<string>): Promise<void> => {
    let result: PreflightReport['checks'][number];
    try {
      result = { check: name, passed: true, detail: await verify() };
    } catch (error) {
      const detail = error instanceof Error ? error.message.slice(0, 1000) : 'Unknown failure';
      result = { check: name, passed: false, detail };
    }
    checks.push(result);
    log('preflight-check', result);
  };
  const refuseUnless = (condition: boolean, problem: string, detail: string): string => {
    if (!condition) throw new Error(problem);
    return detail;
  };

  await check('threshold-set', () => {
    const required = requiredThresholdSet(config.id);
    const problem = `${config.id} requires the ${required} set, not ${config.thresholdSet}`;
    return refuseUnless(config.thresholdSet === required, problem, `applied: ${required}`);
  });
  await check('clean-worktree', async () => {
    const changes = await probes.run('git', ['status', '--porcelain']);
    return refuseUnless(changes === '', 'the worktree has changes', 'no changes');
  });
  await check('origin-main', async () => {
    const head = await probes.run('git', ['rev-parse', 'HEAD']);
    const reply = await probes.run('git', ['ls-remote', 'origin', 'refs/heads/main']);
    const remote = reply.split(/\s/)[0] ?? '';
    const problem = `HEAD ${head}, origin/main ${remote}, campaign commit ${commit}`;
    return refuseUnless(head === remote && head === commit, problem, `HEAD is ${remote}`);
  });
  await check('hosted-ci', () => checkHosted(probes.json, commit));
  await check('quality-gate', () => checkGate(probes.json, commit));
  for (const id of config.targets) {
    const target = targetOf(setup, id);
    await check(`target:${id}`, () => probes.checkTarget(target, join(directory, 'work')));
    await check(`sandbox:${id}`, () => probes.proveSandbox(target, join(proofs, id), dataDir));
  }
  await check('sonar-source', () => setup.checkSonar());
  await check('tirion', () => checkTirion(probes.run));
  await check('disk', () => {
    const free = probes.freeBytes(dataDir);
    const text = `${(free / 1024 ** 3).toFixed(1)} GB free`;
    return refuseUnless(free >= MINIMUM_FREE_BYTES, `only ${text}, 10 GB needed`, text);
  });
  await check('ac-power', async () => {
    const [first = ''] = (await probes.run('/usr/bin/pmset', ['-g', 'batt'])).split('\n');
    return refuseUnless(first.includes("'AC Power'"), first || 'unknown power source', first);
  });
  await check('caffeinate', () => {
    const path = '/usr/bin/caffeinate';
    return refuseUnless(probes.exists(path), `${path} is missing`, path);
  });

  let exclusions: ReturnType<typeof collectExclusions> | null = null;
  await check('exclusions', () => {
    exclusions = collectExclusions(dataDir, excludeFrom);
    const count = new Set(exclusions.flatMap((item) => item.mutants)).size;
    return `${String(exclusions.length)} manifests hashed, ${String(count)} mutants excluded`;
  });
  let queue: Queue | null = null;
  let capacity: Capacity | null = null;
  let decisions: Decisions | null = null;
  await check('capacity', async () => {
    if (exclusions === null) throw new Error('the exclusions are unknown');
    const enumerations: Record<string, Enumeration> = {};
    for (const id of config.targets)
      enumerations[id] = await prepareEnumeration(directory, targetOf(setup, id));
    const plan = await planOrder(config, dataDir, join(directory, 'work'), (id) =>
      targetOf(setup, id),
    );
    queue = buildQueue(config, directory, exclusions, enumerations, plan.order);
    decisions = plan.record()?.decisions ?? null;
    const eligible = Object.fromEntries(
      Object.entries(queue.targets).map(([id, item]) => [id, item.eligible]),
    );
    const sources = [dataDir, ...excludeFrom.map(canonicalPath)];
    capacity = projectCapacity(config, eligible, loadBenchmarks(config, sources));
    for (const line of capacity.arithmetic) log('preflight-capacity', { line });
    const text = `${capacity.executionHours.toFixed(2)} h execution, ${capacity.totalHours.toFixed(2)} h total, ${capacity.thresholdSet} thresholds`;
    return refuseUnless(capacity.passed, `insufficient: ${text}`, text);
  });
  const planned = queue as Queue | null;
  const decided = decisions as Decisions | null;
  return {
    campaignId: config.id,
    commit,
    passed: checks.every((item) => item.passed),
    checks,
    queue: planned && {
      targets: planned.targets,
      exclusions: planned.exclusions,
      batches: planned.batches.length,
      firstBatches: planned.batches.slice(0, 12).map((item) => item.id),
    },
    prioritisation: decided && {
      snapshot: decided.snapshot,
      tiers: decided.tiers,
      promoted: decided.promoted,
      demoted: decided.demoted,
      examples: decided.promotions.slice(0, 5),
    },
    capacity,
    disclosures: [...LIMITATIONS, ...config.disclosures],
  };
}
