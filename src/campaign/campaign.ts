import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { z } from 'zod';
import { hash, readJson, readText, writeJson } from '../evidence/files.js';
import { sanitizeText } from '../execution/process.js';
import type { SandboxPolicy } from '../execution/sandbox.js';
import { PROJECT_ROOT } from '../experiment/python.js';
import type { PromptGenerator } from '../integrations/tirion.js';
import {
  alreadySucceeded,
  runDurableWorkflow,
  withRun,
  type DurableRole,
} from '../orchestration/durable.js';
import { runTarget, type TargetRunOptions } from '../orchestration/target.js';
import { driverHash } from '../target/cases.js';
import { PinnedTarget } from '../target/checkout.js';
import { loadTargetConfig, type TargetConfig } from '../target/config.js';
import { targetSummarySchema, type TargetSummary } from '../target/contracts.js';
import type { CampaignHooks, Enumeration } from '../target/hooks.js';
import { CampaignCalls, INTERRUPTED } from './calls.js';
import { campaignConfigSchema, campaignHash, type CampaignConfig } from './config.js';
import {
  readEvents,
  summarize,
  type CampaignEvent,
  type CampaignSummary,
  type LogEvent,
} from './events.js';
import { asIntegrityFailure, IntegrityError, isIntegrityFailure } from './integrity.js';
import { CampaignLedger, type Batch } from './ledger.js';
import { planOrder } from './prioritise.js';
import {
  buildQueue,
  collectExclusions,
  displayPath,
  exclusionsSchema,
  frozenEnumeration,
  prepareEnumeration,
  queueSchema,
  verifyExclusions,
  type Queue,
} from './queue.js';

const CAMPAIGN_VERSION = 'campaign-v1/omega-1.9.0';
/** A sweep repeats the before/after stage, so it waits until several calls are possible. */
const SWEEP_CALLS = 5;

export interface CampaignSetup {
  /** Canonical path. */
  dataDir: string;
  config: CampaignConfig;
  /** The NightProof commit that runs. A campaign never continues on another one. */
  commit: string;
  /** Resolves to a description, or rejects if the SonarQube source may not be used. */
  checkSonar: () => Promise<string>;
  /** Deterministic test-only hooks; the CLI never supplies substitutes. */
  test?: {
    targets: Record<string, TargetConfig>;
    python: string;
    generator: PromptGenerator;
    sandbox: SandboxPolicy | null;
    onStarted?: ((experimentId: string) => void | Promise<void>) | undefined;
    onClose?: (() => void | Promise<void>) | undefined;
    onBatchEnd?: ((batchId: string) => void | Promise<void>) | undefined;
  };
}

export function campaignDirectory({ dataDir, config }: CampaignSetup): string {
  return join(dataDir, 'campaigns', config.id);
}
export function targetOf({ dataDir, test }: CampaignSetup, id: string): PinnedTarget {
  return new PinnedTarget(test?.targets[id] ?? loadTargetConfig(id), dataDir, test?.python);
}

export const campaignManifestSchema = z.object({
  version: z.literal(CAMPAIGN_VERSION),
  id: z.string(),
  createdAt: z.iso.datetime(),
  windowStartedAt: z.iso.datetime(),
  windowEndsAt: z.iso.datetime(),
  commit: z.string(),
  worktree: z.string(),
  mode: z.enum(['live', 'offline-fixture']),
  config: campaignConfigSchema,
  configHash: z.string(),
  driverHash: z.string(),
  exclusionsSha256: z.string(),
});
export type CampaignManifest = z.infer<typeof campaignManifestSchema>;

const manifestPath = (directory: string): string => join(directory, 'campaign.json');
const exclusionsPath = (directory: string): string => join(directory, 'exclusions.json');
const ledgerPath = (directory: string): string => join(directory, 'ledger.sqlite');
const queuePath = (directory: string): string => join(directory, 'queue.json');

export function campaignExists(directory: string): boolean {
  return existsSync(manifestPath(directory));
}
export function campaignClosed(directory: string): boolean {
  const ledger = new CampaignLedger(ledgerPath(directory));
  try {
    return ledger.get('closedAt') !== null;
  } finally {
    ledger.close();
  }
}

/** Decide the exclusions and the deadline, once. The manifest is written last, as the commit. */
export function createCampaign(
  setup: CampaignSetup,
  excludeFrom: readonly string[],
): CampaignManifest {
  const directory = campaignDirectory(setup);
  if (campaignExists(directory)) throw new Error('This campaign already exists; resume it');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  writeJson(exclusionsPath(directory), collectExclusions(setup.dataDir, excludeFrom));
  // Only from a start that never got as far as its manifest.
  for (const suffix of ['', '-wal', '-shm'])
    rmSync(`${ledgerPath(directory)}${suffix}`, { force: true });
  const started = Date.now();
  const windowStartedAt = new Date(started).toISOString();
  const windowEndsAt = new Date(started + setup.config.windowMinutes * 60000).toISOString();
  const ledger = new CampaignLedger(ledgerPath(directory));
  ledger.set('windowStartedAt', windowStartedAt);
  ledger.set('windowEndsAt', windowEndsAt);
  ledger.close();
  const manifest: CampaignManifest = {
    version: CAMPAIGN_VERSION,
    id: setup.config.id,
    createdAt: windowStartedAt,
    windowStartedAt,
    windowEndsAt,
    commit: setup.commit,
    worktree: displayPath(PROJECT_ROOT),
    mode: setup.test ? 'offline-fixture' : 'live',
    config: setup.config,
    configHash: campaignHash(setup.config),
    driverHash: driverHash(),
    exclusionsSha256: hash(readText(exclusionsPath(directory))),
  };
  writeJson(manifestPath(directory), manifest);
  return manifest;
}

export function announce(manifest: CampaignManifest, log: LogEvent): void {
  const { id, commit, worktree, mode, windowStartedAt, windowEndsAt, config } = manifest;
  log('campaign-created', { campaignId: id, commit, worktree, mode });
  log('window-start', { windowStartedAt, windowEndsAt, windowMinutes: config.windowMinutes });
}

function verifiedManifest(setup: CampaignSetup, ledger: CampaignLedger): CampaignManifest {
  const directory = campaignDirectory(setup);
  const manifest = readJson(manifestPath(directory), campaignManifestSchema);
  if (
    manifest.id !== setup.config.id ||
    manifest.commit !== setup.commit ||
    manifest.configHash !== campaignHash(setup.config) ||
    manifest.driverHash !== driverHash() ||
    manifest.mode !== (setup.test ? 'offline-fixture' : 'live')
  )
    throw new IntegrityError('Campaign identity changed; refusing to continue it');
  if (
    ledger.get('windowStartedAt') !== manifest.windowStartedAt ||
    ledger.get('windowEndsAt') !== manifest.windowEndsAt
  )
    throw new IntegrityError('The recorded campaign windows disagree');
  if (hash(readText(exclusionsPath(directory))) !== manifest.exclusionsSha256)
    throw new IntegrityError('The recorded exclusions have changed');
  verifyExclusions(readJson(exclusionsPath(directory), exclusionsSchema));
  const queue = ledger.get('queueSha256');
  if (queue !== null && hash(readText(queuePath(directory))) !== queue)
    throw new IntegrityError('The frozen queue has changed');
  return manifest;
}

/** Identity of facts that a restarted campaign may report again. */
function factKey(kind: string, fields: Record<string, unknown>): string {
  const names = ['batchId', 'experimentId', 'mutantId', 'attempt', 'evidence', 'outcome'];
  // The outcome of an experiment is not part of its identity: it can only end once.
  const used = kind === 'experiment-end' ? ['experimentId'] : names;
  return JSON.stringify([kind, ...used.map((name) => fields[name] ?? null)]);
}

type Action = { kind: 'batch' | 'sweep'; batch: Batch } | { kind: 'wait'; until: string } | null;

/** The services behind the campaign's Omega roles. */
class CampaignRun {
  private readonly directory: string;
  private readonly seen: Set<string>;
  private readonly calls: CampaignCalls;
  private readonly enumerations = new Map<string, Enumeration>();

  constructor(
    private readonly setup: CampaignSetup,
    private readonly ledger: CampaignLedger,
    private readonly manifest: CampaignManifest,
    private readonly log: LogEvent,
    events: readonly CampaignEvent[],
  ) {
    this.directory = campaignDirectory(setup);
    this.seen = new Set(events.map((event) => factKey(event.kind, event)));
    const { maxCallsPerHour, maxCallsTotal, backoffMs, maxBackoffMs } = setup.config;
    const policy = { maxCallsPerHour, maxCallsTotal, backoffMs, maxBackoffMs };
    this.calls = new CampaignCalls(ledger, policy, log);
    // Already there, unless the process that created the campaign died before writing them.
    announce(manifest, (kind, fields) => {
      this.once(kind, fields);
    });
    this.calls.recover(events);
  }

  private once(kind: string, fields: Record<string, unknown>): void {
    const key = factKey(kind, fields);
    if (this.seen.has(key)) return;
    this.log(kind, fields);
    this.seen.add(key);
  }

  roles(): DurableRole[] {
    const { mode } = this.setup.config.sonar;
    return [
      {
        id: mode === 'snapshot' ? 'snapshot-check' : 'gate-check',
        tool: 'nightproof_campaign_sonar',
        description: 'Verify the SonarQube source that this campaign is allowed to use.',
        execute: () => this.checkSonar(),
      },
      {
        id: 'prioritiser',
        tool: 'nightproof_campaign_prioritise',
        description: 'Freeze the exclusions, the order of all eligible mutants and the batches.',
        execute: () => this.freeze(),
      },
      {
        id: 'batch-runner',
        tool: 'nightproof_campaign_batches',
        description: 'Run each batch as its own durable workflow until the absolute deadline.',
        execute: () => this.runBatches(),
      },
      {
        id: 'close',
        tool: 'nightproof_campaign_close',
        description: 'Record the actual end and summarise the campaign from its events.',
        execute: () => this.close(),
      },
    ].map((role) => ({ ...role, execute: () => marked(role.execute) }));
  }

  private async checkSonar(): Promise<{ detail: string }> {
    const detail = await this.setup.checkSonar();
    this.once('sonar-checked', { mode: this.setup.config.sonar.mode, detail });
    return { detail };
  }

  private async freeze(): Promise<{ batches: number; sha256: string }> {
    const { config } = this.setup;
    if (this.ledger.get('queueSha256') === null) {
      const exclusions = readJson(exclusionsPath(this.directory), exclusionsSchema);
      const enumerations: Record<string, Enumeration> = {};
      for (const id of config.targets)
        enumerations[id] = await prepareEnumeration(this.directory, targetOf(this.setup, id));
      const work = join(this.directory, 'work');
      const plan = await planOrder(config, this.setup.dataDir, work, (id) =>
        targetOf(this.setup, id),
      );
      const queue = buildQueue(config, this.directory, exclusions, enumerations, plan.order);
      const record = plan.record();
      if (record) {
        writeJson(join(this.directory, 'sonar-decisions.json'), record.decisions);
        writeJson(join(this.directory, 'priorities.json'), record.priorities);
        const { snapshot, tiers, promoted, demoted } = record.decisions;
        const { id: snapshotId, binding } = snapshot;
        this.once('sonar-prioritised', { snapshotId, binding, tiers, promoted, demoted });
      }
      writeJson(queuePath(this.directory), queue);
      this.ledger.addBatches(queue.batches);
      this.ledger.set('queueSha256', hash(readText(queuePath(this.directory))));
    }
    const queue = this.queue();
    const sha256 = this.ledger.get('queueSha256') ?? '';
    this.once('queue-frozen', {
      sha256,
      targets: queue.targets,
      exclusions: queue.exclusions,
      batches: queue.batches.length,
      ordering: queue.ordering,
    });
    return { batches: queue.batches.length, sha256 };
  }
  private queue(): Queue {
    return readJson(queuePath(this.directory), queueSchema);
  }

  private get endsAt(): number {
    return Date.parse(this.manifest.windowEndsAt);
  }
  /** Unfinished work first; then nothing new after the deadline. */
  private next(): Action {
    const batches = this.ledger.batches();
    const open = batches.find((item) => item.status === 'running' || item.sweeping === 1);
    if (open) return { kind: open.sweeping === 1 ? 'sweep' : 'batch', batch: open };
    if (Date.now() >= this.endsAt) return null;
    const deferred = batches.find((item) => item.status === 'completed' && item.deferred > 0);
    const pending = batches.find((item) => item.status === 'pending');
    const enough = pending ? Math.min(SWEEP_CALLS, deferred?.deferred ?? 0) : 1;
    if (deferred && this.calls.available() >= enough) return { kind: 'sweep', batch: deferred };
    if (pending) return { kind: 'batch', batch: pending };
    const until = deferred ? (this.calls.blocked()?.retryAt ?? null) : null;
    return until === null || Date.parse(until) >= this.endsAt ? null : { kind: 'wait', until };
  }

  private async runBatches(): Promise<{ completed: number; failed: number }> {
    for (let action = this.next(); action !== null; action = this.next()) {
      if (action.kind === 'wait') await this.wait(action.until);
      else await this.runBatch(action.batch, action.kind === 'sweep');
    }
    const batches = this.ledger.batches();
    const count = (status: Batch['status']): number =>
      batches.filter((item) => item.status === status).length;
    return { completed: count('completed'), failed: count('failed') };
  }

  /** Only when no other work exists. Never counted as work. */
  private async wait(until: string): Promise<void> {
    const started = Date.now();
    this.log('waiting-start', { state: 'WAITING', until });
    await setTimeout(Math.max(1, Date.parse(until) - started));
    this.log('waiting-end', { state: 'WAITING', until, durationMs: Date.now() - started });
  }

  private async runBatch(batch: Batch, sweep: boolean): Promise<void> {
    const { id: batchId, target } = batch;
    if (sweep) {
      this.ledger.setSweep(batchId, true, batch.deferred);
      this.log('sweep-start', { batchId, target, deferred: batch.deferred });
    } else {
      this.ledger.setStatus(batchId, 'running');
      const mutants = this.mutantsOf(batchId).length;
      this.once('batch-start', { batchId, target, mutants });
    }
    const callsBefore = this.ledger.calls().length;
    let summary: TargetSummary;
    try {
      ({ summary } = await runTarget(this.batchOptions(batch, sweep)));
    } catch (error) {
      if (isIntegrityFailure(error)) throw error;
      const reason = sanitizeText(error instanceof Error ? error.message : 'Unknown failure');
      this.once(sweep ? 'sweep-failed' : 'batch-end', {
        batchId,
        target,
        outcome: 'failed',
        reason,
      });
      if (sweep) this.ledger.setSweep(batchId, false, 0);
      else this.ledger.setStatus(batchId, 'failed', reason);
      return;
    }
    const survivors = summary.survivors ?? [];
    const left = survivors.filter((item) => item.resolution === 'deferred-quota').length;
    // A sweep that could not ask anything, although calls were possible, would repeat forever.
    const stuck = sweep && this.ledger.calls().length === callsBefore && !this.calls.blocked();
    const deferred = stuck ? 0 : left;
    if (sweep) this.log('sweep-end', { batchId, target, deferred: left });
    else {
      this.once('batch-end', {
        batchId,
        target,
        outcome: 'completed',
        experiments: summary.results.length,
        outcomes: summary.outcomes,
        deferred: left,
      });
      this.ledger.setStatus(batchId, 'completed');
    }
    this.ledger.setSweep(batchId, false, deferred);
    if (!sweep) await this.setup.test?.onBatchEnd?.(batchId);
  }

  private mutantsOf(batchId: string): string[] {
    const found = this.queue().batches.find((item) => item.id === batchId);
    if (!found) throw new IntegrityError('The campaign ledger and queue disagree');
    return found.mutants;
  }

  private batchOptions({ id, target }: Batch, sweep: boolean): TargetRunOptions {
    const { dataDir, config, test } = this.setup;
    const started = existsSync(join(dataDir, 'runs', id, 'manifest.json'));
    const targetConfig = test?.targets[target];
    return {
      runId: id,
      dataDir,
      sweep,
      campaign: this.hooks(target),
      ...(started
        ? {}
        : {
            start: {
              target,
              request: { mode: 'queue', campaign: config.id, mutants: this.mutantsOf(id) },
            },
          }),
      ...(test && targetConfig
        ? {
            test: {
              config: targetConfig,
              python: test.python,
              generator: test.generator,
              sandbox: test.sandbox,
              ...(test.onStarted ? { onStarted: test.onStarted } : {}),
            },
          }
        : {}),
    };
  }

  private hooks(target: string): CampaignHooks {
    let enumeration = this.enumerations.get(target);
    if (!enumeration) {
      const sha256 = this.queue().targets[target]?.enumerationSha256 ?? '';
      enumeration = frozenEnumeration(this.directory, targetOf(this.setup, target), sha256);
      this.enumerations.set(target, enumeration);
    }
    return {
      calls: this.calls,
      enumeration,
      observe: (kind, fields) => {
        const name = fields['outcomeClass'];
        const invalid = ['test-timeout', 'case-timeout', 'other-invalid'].includes(String(name));
        if (kind === 'experiment-end' && invalid) this.once(`experiment-${String(name)}`, fields);
        this.once(kind, fields);
      },
    };
  }

  private async close(): Promise<{ completed: number }> {
    this.once('window-end', { windowEndsAt: this.manifest.windowEndsAt });
    await this.setup.test?.onClose?.();
    const summary = summarize(readEvents(this.directory));
    writeJson(join(this.directory, 'campaign-summary.json'), summary);
    this.once('campaign-closed', {
      batchesCompleted: summary.batches.completed,
      batchesFailed: summary.batches.failed,
      validResultsPerHour: summary.validResultsPerHour,
    });
    return { completed: summary.batches.completed };
  }
}

/** Omega keeps only the message of a failed role, so an integrity failure is marked in it. */
async function marked(execute: () => Promise<unknown>): Promise<unknown> {
  try {
    return await execute();
  } catch (error) {
    throw asIntegrityFailure(error);
  }
}

const sameSet = (left: readonly unknown[], right: readonly unknown[]): boolean =>
  left.length === right.length &&
  new Set(left).size === left.length &&
  right.every((item) => left.includes(item));

/** Compare the campaign's events with its ledger and with every completed batch. */
export function checkCampaign(setup: CampaignSetup, ledger: CampaignLedger): CampaignSummary {
  const events = readEvents(campaignDirectory(setup));
  const of = (kind: string, outcome?: string): CampaignEvent[] =>
    events.filter(
      (event) => event.kind === kind && (outcome === undefined || event['outcome'] === outcome),
    );
  const completed = ledger.batches().filter((item) => item.status === 'completed');
  if (
    !sameSet(
      of('batch-end', 'completed').map((event) => event['batchId']),
      completed.map((item) => item.id),
    )
  )
    throw new IntegrityError('The batch events and the campaign ledger disagree');
  const ends = of('experiment-end').filter((event) => event['stage'] === 'existing-suite');
  for (const { id } of completed) {
    const path = join(setup.dataDir, 'runs', id, 'summary.json');
    const { results } = readJson(path, targetSummarySchema);
    const recorded = ends.filter((event) => event['batchId'] === id);
    if (
      !sameSet(
        recorded.map((event) => event['mutantId']),
        results.map((item) => item.mutantId),
      )
    )
      throw new IntegrityError(`The experiment events and the results of ${id} disagree`);
  }
  const calls = ledger.calls();
  const ids = (kind: string): unknown[] => of(kind).map((event) => event['callId']);
  const interrupted = calls.filter((call) => call.outcome === INTERRUPTED);
  const finished = calls.filter((call) => call.outcome !== INTERRUPTED);
  if (
    !sameSet(
      ids('model-call-started'),
      calls.map((call) => call.id),
    ) ||
    !sameSet(
      ids('model-call-finished'),
      finished.map((call) => call.id),
    ) ||
    !sameSet(
      ids('model-call-interrupted'),
      interrupted.map((call) => call.id),
    )
  )
    throw new IntegrityError('The model call events and the campaign ledger disagree');
  return summarize(events);
}

/** Run or continue a created campaign. The caller holds its lock. */
export async function runCampaign(setup: CampaignSetup, log: LogEvent): Promise<CampaignSummary> {
  const directory = campaignDirectory(setup);
  const { config } = setup;
  const ledger = new CampaignLedger(ledgerPath(directory));
  try {
    const manifest = verifiedManifest(setup, ledger);
    const events = readEvents(directory);
    const run = new CampaignRun(setup, ledger, manifest, log, events);
    return await withRun(directory, directory, async (store) => {
      const mode = manifest.mode;
      if (!store.getRun(config.id)) {
        const { createdAt } = manifest;
        const repository = {
          id: 'nightproof-campaign',
          path: config.id,
          revision: setup.commit,
          language: 'python' as const,
          isSample: false,
        };
        store.createRun({
          id: config.id,
          mode,
          status: 'pending',
          createdAt,
          updatedAt: createdAt,
          repository,
        });
      }
      if (!alreadySucceeded(store, config.id, CAMPAIGN_VERSION))
        await runDurableWorkflow({
          runId: config.id,
          directory,
          store,
          mode,
          id: 'nightproof-campaign-v1',
          name: 'Check SonarQube, freeze the queue, run batches until the deadline, close',
          version: CAMPAIGN_VERSION,
          roles: run.roles(),
          finalCheck: () => checkCampaign(setup, ledger),
        });
      const summary = checkCampaign(setup, ledger);
      // Last of all, because a supervisor starts nothing again once this is set.
      if (ledger.get('closedAt') === null) ledger.set('closedAt', new Date().toISOString());
      return summary;
    });
  } catch (error) {
    const failure = asIntegrityFailure(error);
    const reason = failure instanceof Error ? failure.message : 'Unknown failure';
    log(failure instanceof IntegrityError ? 'integrity-refusal' : 'campaign-failure', { reason });
    throw failure;
  } finally {
    ledger.close();
  }
}
