import { join } from 'node:path';
import { parseConfig } from '../config.js';
import { canonicalPath } from '../evidence/files.js';
import { PROJECT_ROOT } from '../experiment/python.js';
import { PinnedTarget } from '../target/checkout.js';
import { loadTargetConfig } from '../target/config.js';
import { campaignDirectory, campaignExists, type CampaignSetup } from './campaign.js';
import { loadCampaignConfig } from './config.js';
import { checkGate, fetchJson, fetchText, liveProbes, preflight } from './preflight.js';
import { GATE_FALLBACK } from './prioritise.js';
import { copySnapshot, describeSnapshot, loadSnapshot, takeSnapshot } from './sonar.js';
import {
  runAsChild,
  runManually,
  supervise,
  TOKEN_VARIABLE,
  type CampaignRuntime,
} from './supervisor.js';

export const CAMPAIGN_USAGE = [
  '  campaign preflight <id> [--exclude-from DIR]...  check everything and start nothing',
  '  campaign supervise <id> [--start [--exclude-from DIR]...]',
  '                                                  start or continue under a supervisor',
  '  campaign start <id> [--exclude-from DIR]...     start without a supervisor',
  '  campaign resume <id>                            continue without a supervisor',
  '  sonar-snapshot <target> <project-key>           freeze public SonarQube data of the pin',
  '  sonar-copy <campaign> <data-directory>          copy the snapshot that a campaign needs',
].join('\n');

/** Snapshot commands: read-only for SonarQube, and without any credential. */
export async function sonarCommand(
  command: string,
  first: string,
  second: string,
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const dataDir = canonicalPath(parseConfig(env).dataDir);
  if (command === 'sonar-snapshot') {
    const target = new PinnedTarget(loadTargetConfig(first), dataDir);
    const data = await takeSnapshot({
      dataDir,
      target: first,
      projectKey: second,
      commit: target.config.commit,
      paths: await target.paths(),
      fetch: fetchText,
    });
    return JSON.stringify({ ...data.snapshot, sha256: data.sha256 }, null, 2);
  }
  const { sonar } = loadCampaignConfig(first);
  if (sonar.mode === 'gate-fallback') return GATE_FALLBACK;
  const { commit } = loadTargetConfig(sonar.target);
  return describeSnapshot(copySnapshot(sonar, commit, canonicalPath(second), dataDir));
}

async function liveRuntime(id: string, env: NodeJS.ProcessEnv): Promise<CampaignRuntime> {
  const config = loadCampaignConfig(id);
  const commit = await liveProbes.run('git', ['rev-parse', 'HEAD']);
  const dataDir = canonicalPath(parseConfig(env).dataDir);
  const { sonar } = config;
  const setup: CampaignSetup = {
    dataDir,
    config,
    commit,
    checkSonar: async () =>
      sonar.mode === 'snapshot'
        ? describeSnapshot(loadSnapshot(dataDir, sonar, loadTargetConfig(sonar.target).commit))
        : `${GATE_FALLBACK} ${await checkGate(fetchJson, commit)}`,
  };
  return {
    setup,
    preflight: (excludeFrom, log) => preflight(setup, liveProbes, excludeFrom, log),
    childCommand: [
      process.execPath,
      '--import',
      'tsx',
      join(PROJECT_ROOT, 'src/target-cli.ts'),
      'campaign',
      'resume',
      id,
    ],
  };
}

/** Null when the arguments are not a campaign command. */
export async function campaignCommand(
  [action, id, ...rest]: readonly (string | undefined)[],
  options: { start: boolean; excludeFrom: readonly string[] },
  env: NodeJS.ProcessEnv,
): Promise<string | null> {
  const known = ['preflight', 'supervise', 'start', 'resume'];
  if (!action || !known.includes(action) || !id || rest.length > 0) return null;
  const starts = action === 'start' || action === 'preflight' || options.start;
  if ((options.start && action !== 'supervise') || (options.excludeFrom.length > 0 && !starts))
    return null;
  const runtime = await liveRuntime(id, env);
  const print = (value: unknown): string => JSON.stringify(value, null, 2);
  const token = env[TOKEN_VARIABLE];
  if (action === 'preflight') {
    if (campaignExists(campaignDirectory(runtime.setup)))
      throw new Error('This campaign has already started');
    // Nothing is written to the campaign's events: they begin with its real start.
    const report = await runtime.preflight(options.excludeFrom, () => undefined);
    if (!report.passed) process.exitCode = 1;
    return print(report);
  }
  if (action === 'supervise') {
    process.exitCode = await supervise(runtime, options);
    return print({ campaignId: id, exitCode: process.exitCode });
  }
  if (action === 'resume' && token !== undefined) return print(await runAsChild(runtime, token));
  return print(await runManually(runtime, { ...options, start: action === 'start' }));
}
