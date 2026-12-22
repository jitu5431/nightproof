import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseConfig } from './config.js';
import { jsonObjectSchema } from './domain/models.js';
import { assertRunId, canonicalPath, readJson, readText } from './evidence/files.js';
import { manifestSchema, verificationSchema } from './experiment/contracts.js';
import { readVerifiedResult } from './experiment/engine.js';
import { sanitizeText } from './execution/process.js';
import { createLogger } from './logging.js';
import { runSampleExperiment } from './orchestration/experiment.js';
import { StateStore } from './persistence/store.js';

export async function experimentCommand(args: string[], env: NodeJS.ProcessEnv): Promise<string> {
  const [command, runId, flag] = args;
  if (
    !runId ||
    !command ||
    !['run', 'resume', 'inspect', 'patch'].includes(command) ||
    args.length > 3 ||
    (flag !== undefined &&
      (!['run', 'resume'].includes(command) ||
        !['--pause-after=planner', '--pause-after=writer', '--retry-preflight'].includes(flag)))
  ) {
    throw new Error(
      'Usage: npm run experiment -- <run|resume|inspect|patch> <run-id> [--pause-after=planner|writer|--retry-preflight]',
    );
  }
  assertRunId(runId);
  const config = parseConfig(env);
  const directory = canonicalPath(join(config.dataDir, 'runs', runId));
  if (command === 'run' || command === 'resume') {
    const result = await runSampleExperiment({
      runId,
      dataDir: config.dataDir,
      timeoutMs: config.experimentTimeoutMs,
      requireExisting: command === 'resume',
      retryPreflight: flag === '--retry-preflight',
      ...(flag?.startsWith('--pause-after=')
        ? {
            pauseAfter:
              flag === '--pause-after=planner' ? ('planner' as const) : ('writer' as const),
          }
        : {}),
    });
    return JSON.stringify(result, null, 2);
  }
  const manifest = readJson(join(directory, 'manifest.json'), manifestSchema);
  if (command === 'patch') {
    const verification = readVerifiedResult(directory, runId);
    if (!verification.accepted || verification.patchPath !== join(directory, 'test-only.patch'))
      throw new Error('No verified test-only patch exists');
    return readText(verification.patchPath);
  }
  const store = new StateStore(join(config.dataDir, 'state.sqlite'));
  try {
    return JSON.stringify(
      {
        directory,
        manifest,
        run: store.getRun(runId),
        experiment: store.getExperiment(manifest.experimentId),
        checkpoint: store.latestCheckpoint(runId),
        verification: existsSync(join(directory, 'verification.json'))
          ? readJson(join(directory, 'verification.json'), verificationSchema)
          : null,
        lastRecordedFailure: existsSync(join(directory, 'failure.json'))
          ? readJson(join(directory, 'failure.json'), jsonObjectSchema)
          : null,
      },
      null,
      2,
    );
  } finally {
    store.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    console.log(await experimentCommand(process.argv.slice(2), process.env));
  } catch (error) {
    createLogger().error('Experiment command failed', {
      reason: sanitizeText(error instanceof Error ? error.message : 'Unknown failure'),
    });
    process.exitCode = 1;
  }
}
