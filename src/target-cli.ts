import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { CAMPAIGN_USAGE, campaignCommand, sonarCommand } from './campaign/command.js';
import { exitCodeOf } from './campaign/supervisor.js';
import { parseConfig } from './config.js';
import { assertRunId, canonicalPath, readJson } from './evidence/files.js';
import { sanitizeText } from './execution/process.js';
import { EVIDENCE_USAGE, evidenceCommand } from './export/command.js';
import { defaultSandbox } from './execution/sandbox.js';
import { createLogger } from './logging.js';
import { runTarget } from './orchestration/target.js';
import { StateStore } from './persistence/store.js';
import { checkConsistency } from './target/consistency.js';
import { PinnedTarget } from './target/checkout.js';
import { loadTargetConfig } from './target/config.js';
import { proveSandbox } from './target/proof.js';
import { requestSchema, targetManifestSchema, targetSummarySchema } from './target/contracts.js';
import { combineProjections, project, projectConservatively } from './target/stats.js';

export const USAGE = [
  'Usage: npm run target -- <command>',
  '  setup <target>                                  clone the pin and create its venv',
  '  sandbox-proof <target> <proof-id>               prove that target code is confined',
  '  investigate <target> <run-id>                   run the configured investigations',
  '  benchmark <target> <run-id> --count N --seed N  time a sample of mutants',
  '     --generate N        also ask Tirion for tests of N survivors (default 0)',
  '     --exclude-run ID    never sample mutants of that run again (repeatable)',
  '     --with-run ID       add its mutants and tests to the before/after stage (repeatable)',
  '  resume <run-id> [--retry-preflight]             continue an interrupted run',
  '  inspect <run-id>                                check and print stored results',
  '  project <investigation-run> <benchmark-run>...  size a seven-hour run',
  '  project-conservative --safe-calls N <run>...    size it without overstating the work',
  '     --exclude-run ID    also leave out mutants which that run executed (repeatable)',
  CAMPAIGN_USAGE,
  EVIDENCE_USAGE,
].join('\n');

export async function targetCommand(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const { positionals, values } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      count: { type: 'string' },
      seed: { type: 'string' },
      generate: { type: 'string' },
      'exclude-run': { type: 'string', multiple: true },
      'with-run': { type: 'string', multiple: true },
      'safe-calls': { type: 'string' },
      'retry-preflight': { type: 'boolean' },
      'exclude-from': { type: 'string', multiple: true },
      start: { type: 'boolean' },
      from: { type: 'string' },
      to: { type: 'string' },
      replace: { type: 'boolean' },
    },
  });
  const [command, first, second, ...rest] = positionals;
  if (command === 'evidence') {
    const { from, to, replace = false } = values;
    const reply = await evidenceCommand(positionals.slice(1), { from, to, replace }, env);
    if (reply === null) throw new Error(USAGE);
    return reply;
  }
  if (command === 'campaign') {
    const options = { start: values.start ?? false, excludeFrom: values['exclude-from'] ?? [] };
    const reply = await campaignCommand(positionals.slice(1), options, env);
    if (reply === null) throw new Error(USAGE);
    return reply;
  }
  const { dataDir } = parseConfig(env);
  const directoryOf = (runId: string): string => {
    assertRunId(runId);
    return join(canonicalPath(dataDir), 'runs', runId);
  };
  const read = (runId: string) => ({
    manifest: readJson(join(directoryOf(runId), 'manifest.json'), targetManifestSchema),
    summary: readJson(join(directoryOf(runId), 'summary.json'), targetSummarySchema),
  });
  const print = (value: unknown): string => JSON.stringify(value, null, 2);
  if (command === 'project' && first && second) {
    const { survivorCyclesMs } = read(first).summary;
    return print(
      combineProjections(
        [second, ...rest].map((runId) => {
          const { manifest, summary } = read(runId);
          return project(manifest, summary, survivorCyclesMs);
        }),
      ),
    );
  }
  if (command === 'project-conservative' && first)
    return print(
      projectConservatively(
        positionals.slice(1).map(read),
        z.coerce.number().int().nonnegative().parse(values['safe-calls']),
        (values['exclude-run'] ?? []).map((runId) =>
          readJson(join(directoryOf(runId), 'manifest.json'), targetManifestSchema),
        ),
      ),
    );
  if (rest.length > 0 || !first) throw new Error(USAGE);
  if ((command === 'sonar-snapshot' || command === 'sonar-copy') && second)
    return sonarCommand(command, first, second, env);
  if (command === 'setup' && !second)
    return print(
      await new PinnedTarget(loadTargetConfig(first), canonicalPath(dataDir)).setup(
        env['PATH'] ?? '/usr/bin:/bin',
      ),
    );
  if (command === 'sandbox-proof' && second) {
    const data = canonicalPath(dataDir);
    const directory = directoryOf(second);
    if (existsSync(directory)) throw new Error('This proof ID already exists');
    const target = new PinnedTarget(loadTargetConfig(first), data);
    const proof = await proveSandbox(target, directory, defaultSandbox(data));
    if (!proof.passed) process.exitCode = 1;
    return print(proof);
  }
  if ((command === 'investigate' || command === 'benchmark') && second) {
    const request = requestSchema.parse({
      mode: command,
      count: Number(values.count),
      seed: Number(values.seed),
      generate: Number(values.generate ?? 0),
      excludeRuns: values['exclude-run'] ?? [],
      withRuns: values['with-run'] ?? [],
    });
    return print(await runTarget({ runId: second, dataDir, start: { target: first, request } }));
  }
  if (command === 'resume' && !second)
    return print(
      await runTarget({
        runId: first,
        dataDir,
        retryPreflight: values['retry-preflight'] ?? false,
      }),
    );
  if (command === 'inspect' && !second) {
    const { manifest, summary } = read(first);
    const store = new StateStore(join(canonicalPath(dataDir), 'state.sqlite'));
    try {
      const consistency = checkConsistency(store, directoryOf(first), first);
      return print({ manifest, consistency, summary });
    } finally {
      store.close();
    }
  }
  throw new Error(USAGE);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    console.log(await targetCommand(process.argv.slice(2), process.env));
  } catch (error) {
    createLogger().error('Target command failed', {
      reason: sanitizeText(error instanceof Error ? error.message : 'Unknown failure'),
    });
    process.exitCode = exitCodeOf(error);
  }
}
