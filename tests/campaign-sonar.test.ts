import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { sonarCommand } from '../src/campaign/command.js';
import { loadCampaignConfig, type CampaignConfig } from '../src/campaign/config.js';
import { checkGate } from '../src/campaign/preflight.js';
import { enclosing, GATE_FALLBACK, planOrder, rank } from '../src/campaign/prioritise.js';
import { NO_SONAR } from '../src/campaign/queue.js';
import {
  bindingOf,
  copySnapshot,
  describeSnapshot,
  loadSnapshot,
  takeSnapshot,
  type FetchText,
  type SnapshotMode,
  type SonarData,
} from '../src/campaign/sonar.js';
import { atomicWrite, readText } from '../src/evidence/files.js';
import { PYTHON } from '../src/experiment/python.js';
import { PinnedTarget } from '../src/target/checkout.js';
import type { Mutant } from '../src/target/contracts.js';
import { enumerateMutants, pinnedSources } from '../src/target/enumeration.js';
import { campaignConfig } from './helpers/campaign-fixture.js';
import { temporaryDirectory } from './helpers/fixtures.js';
import { targetFixture } from './helpers/target-fixture.js';

const KEY = 'example_mini';
const issue = (key: string, path: string, line: number | undefined, severity = 'MAJOR') => ({
  key,
  rule: `python:${key}`,
  severity,
  component: `${KEY}:${path}`,
  ...(line === undefined ? {} : { line }),
  message: `Finding ${key}`,
});
const file = (path: string, values: Record<string, number>) => ({
  key: `${KEY}:${path}`,
  measures: Object.entries(values).map(([metric, value]) => ({ metric, value: String(value) })),
});

/** Serves canned responses, two items per page. */
function api(
  revision: string | undefined,
  issues: ReturnType<typeof issue>[],
  files: ReturnType<typeof file>[],
): { fetch: FetchText; urls: string[] } {
  const urls: string[] = [];
  return {
    urls,
    fetch: (url) => {
      urls.push(url);
      const page = Number(new URL(url).searchParams.get('p') ?? 1);
      const cut = <T>(items: T[]): T[] => items.slice((page - 1) * 2, page * 2);
      const paging = (total: number) => ({ pageIndex: page, pageSize: 2, total });
      if (url.includes('project_analyses'))
        return Promise.resolve(
          JSON.stringify({
            analyses: [{ key: 'a1', date: '2026-01-02T03:04:05+0000', revision }],
          }),
        );
      return Promise.resolve(
        JSON.stringify(
          url.includes('issues/search')
            ? { paging: paging(issues.length), issues: cut(issues) }
            : { paging: paging(files.length), components: cut(files) },
        ),
      );
    },
  };
}

async function prepare(t: TestContext, revision?: (commit: string) => string | undefined) {
  const root = temporaryDirectory(t);
  const dataDir = join(root, 'data');
  const config = targetFixture(root);
  const target = new PinnedTarget(config, dataDir, PYTHON);
  await target.setup('/usr/bin:/bin');
  const found = revision ? revision(config.commit) : config.commit;
  const { fetch, urls } = api(
    found,
    [
      issue('low', 'mini/limits.py', 13, 'MINOR'),
      issue('high', 'mini/limits.py', 13, 'BLOCKER'),
      issue('file', 'mini/limits.py', undefined),
      issue('gone', 'mini/removed.py', 1),
      issue('test', 'tests/test_limits.py', 1),
    ],
    [
      file('mini/limits.py', { cognitive_complexity: 3, ncloc: 10, code_smells: 1 }),
      file('mini/__init__.py', { ncloc: 0 }),
      file('tests/test_limits.py', { ncloc: 9 }),
    ],
  );
  const paths = await target.paths();
  const take = () =>
    takeSnapshot({ dataDir, target: 'mini', projectKey: KEY, commit: config.commit, paths, fetch });
  return { root, dataDir, config, target, take, urls };
}
const modeOf = ({ snapshot, sha256 }: SonarData): SnapshotMode => ({
  mode: 'snapshot',
  target: snapshot.target,
  projectKey: snapshot.projectKey,
  snapshotId: snapshot.id,
  sha256,
});

await test('a snapshot reads every page, maps exact paths and keeps a stable hash', async (t) => {
  const { root, dataDir, config, take, urls } = await prepare(t);
  const data = await take();
  assert.equal(urls.filter((url) => url.includes('issues/search')).length, 3);
  assert.equal(urls.filter((url) => url.includes('component_tree')).length, 2);
  assert.equal(data.snapshot.binding, 'VERIFIED');
  assert.deepEqual(data.snapshot.counts, { issues: 5, measuredFiles: 3, ncloc: 19 });
  assert.deepEqual(data.snapshot.unmatched, ['mini/removed.py']);
  assert.equal(data.measures['mini/limits.py']?.['cognitive_complexity'], 3);
  const again = await take();
  assert.equal(again.sha256, data.sha256);
  assert.equal(again.snapshot.id, data.snapshot.id);
  assert.match(describeSnapshot(data), /binding VERIFIED/);

  const mode = modeOf(data);
  const other = join(root, 'other');
  assert.equal(copySnapshot(mode, config.commit, dataDir, other).sha256, data.sha256);
  const changed = { ...mode, sha256: '0'.repeat(64) };
  assert.throws(() => loadSnapshot(other, changed, config.commit), /hash mismatch/);
  assert.throws(() => loadSnapshot(other, mode, 'b'.repeat(40)), /pinned commit|identity/);
  assert.throws(() => loadSnapshot(root, mode, config.commit), /missing/);
  const raw = join(other, 'sonar/mini', mode.snapshotId, 'issues-1.json');
  atomicWrite(raw, readText(raw).replace('BLOCKER', 'INFO'));
  assert.throws(() => loadSnapshot(other, mode, config.commit), /response hash mismatch/);
});

await test('a missing revision is labelled UNVERIFIED, and another one is refused', async (t) => {
  assert.equal(bindingOf('abc', 'abc'), 'VERIFIED');
  assert.equal(bindingOf(undefined, 'abc'), 'UNVERIFIED');
  assert.throws(() => bindingOf('abd', 'abc'), /not the pinned commit/);
  const unbound = await prepare(t, () => undefined);
  const data = await unbound.take();
  assert.equal(data.snapshot.binding, 'UNVERIFIED');
  assert.match(describeSnapshot(data), /UNVERIFIED/);
  const sonar = modeOf(data);
  const config: CampaignConfig = { ...campaignConfig(['mini']), sonar };
  const work = join(unbound.root, 'work');
  mkdirSync(work);
  const plan = await planOrder(config, unbound.dataDir, work, () => unbound.target);
  const { sources } = await pinnedSources(unbound.target, work);
  const { all } = await enumerateMutants(unbound.config, sources);
  assert.match(plan.order('mini', all).label, /UNVERIFIED/);
  assert.ok(plan.record()?.priorities.every((item) => item.binding === 'UNVERIFIED'));
  const foreign = await prepare(t, () => 'c'.repeat(40));
  await assert.rejects(foreign.take(), /not the pinned commit/);
});

await test('findings order mutants by tier, score and stable ID, and other targets keep theirs', async (t) => {
  const { root, dataDir, config, target, take } = await prepare(t);
  const data = await take();
  const work = join(root, 'work');
  mkdirSync(work);
  const { sources } = await pinnedSources(target, work);
  const { all } = await enumerateMutants(config, sources);
  const campaign: CampaignConfig = { ...campaignConfig(['mini']), sonar: modeOf(data) };
  const plan = await planOrder(campaign, dataDir, work, () => target);
  assert.equal(plan.record(), null);
  assert.deepEqual(plan.order('other', all), { label: NO_SONAR, mutants: all });
  const { mutants, label } = plan.order('mini', all);
  assert.equal(label, 'SonarQube order, binding VERIFIED');
  assert.deepEqual(plan.order('mini', [...all].reverse()).mutants, mutants);
  plan.order('mini', all);
  const record = plan.record();
  assert.ok(record);
  // Both line findings are in `both`, which comes last in the default order.
  const first = record.priorities.filter((item) => item.tier === 1);
  assert.equal(first.length, all.filter((mutant) => mutant.function === 'both').length);
  assert.ok(first.every((item) => item.function === 'both' && item.score === 7));
  assert.deepEqual(first[0]?.reasons.map((item) => item.issue).sort(), ['high', 'low']);
  assert.deepEqual(
    mutants.slice(0, first.length).map((mutant) => mutant.id),
    first.map((item) => item.mutantId).sort(),
  );
  assert.equal(record.priorities.at(-1)?.tier, 2);
  const { decisions } = record;
  assert.equal(decisions.promoted + decisions.demoted + decisions.unchanged, all.length);
  assert.ok(decisions.promotions.length > 0);
  assert.deepEqual(decisions.promotions[0]?.findings.map((item) => item.issue).sort(), [
    'high',
    'low',
  ]);
  assert.deepEqual(
    decisions.issuesOutsideMutatedFiles.map((item) => item.key),
    ['gone', 'test'],
  );
  assert.match(decisions.spansHelperSha256, /^[0-9a-f]{64}$/);

  const [some] = all;
  assert.ok(some);
  const unknown: Mutant = { ...some, file: 'mini/unmeasured.py' };
  assert.equal(rank([unknown], {}, data)[0]?.tier, 3);
  const spans = [
    { name: 'outer', start: 1, end: 9 },
    { name: 'outer.inner', start: 3, end: 5 },
  ];
  assert.equal(enclosing(spans, 4)?.name, 'outer.inner');
  assert.equal(enclosing(spans, 6)?.name, 'outer');
  assert.equal(enclosing(spans, 10), null);
});

await test('the gate fallback is labelled and reads only the gate of this commit', async (t) => {
  const root = temporaryDirectory(t);
  const never = (): never => {
    throw new Error('The fallback needs no target');
  };
  const plan = await planOrder(campaignConfig(['mini']), root, root, never);
  assert.deepEqual(plan.order('mini', []), { label: GATE_FALLBACK, mutants: [] });
  assert.equal(plan.record(), null);
  const reply = (status: string) => (url: string) =>
    Promise.resolve(
      url.includes('qualitygates')
        ? { projectStatus: { status } }
        : { analyses: [{ date: 'x', revision: 'abc' }] },
    );
  assert.match(await checkGate(reply('OK'), 'abc'), /OK for abc/);
  await assert.rejects(checkGate(reply('ERROR'), 'abc'), /quality gate is ERROR/);
  await assert.rejects(checkGate(reply('OK'), 'abd'), /latest analysis/);
});

await test('both committed campaigns use the same verified snapshot of the pinned commit', async (t) => {
  const night = loadCampaignConfig('night-001').sonar;
  assert.equal(night.mode, 'snapshot');
  assert.deepEqual(loadCampaignConfig('rehearsal-001').sonar, night);
  const env = { NIGHTPROOF_DATA_DIR: temporaryDirectory(t) };
  await assert.rejects(
    sonarCommand('sonar-copy', 'night-001', temporaryDirectory(t), env),
    /snapshot .* is missing/,
  );
});

await test('the launch script validates its arguments and changes nothing in a dry run', (t) => {
  const root = temporaryDirectory(t);
  mkdirSync(join(root, 'data/runs'), { recursive: true });
  const run = (...args: string[]) =>
    spawnSync('/bin/bash', [resolve('scripts/night-launch.sh'), ...args], { encoding: 'utf8' });
  const valid = ['--campaign', 'night-001', '--commit', 'a'.repeat(40), '--worktree'];
  const worktree = join(root, 'night');
  const good = run(...valid, worktree, '--exclude-from', join(root, 'data'), '--dry-run');
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /campaign supervise night-001 --start --exclude-from \/.*\/data/);
  assert.match(good.stdout, /tail -n 20 -F .*campaigns\/night-001\/campaign-events\.jsonl/);
  for (const args of [
    [],
    ['--campaign'],
    ['--campaign', '--commit'],
    ['--campaign', '../x', '--commit', 'a'.repeat(40), '--worktree', worktree],
    ['--campaign', 'night-001', '--commit', 'main', '--worktree', worktree],
    [...valid, 'relative'],
    [...valid, resolve('.nightproof/night')],
    [...valid, worktree, '--exclude-from', join(root, 'absent')],
    [...valid, worktree, '--force'],
  ]) {
    const refused = run(...args, '--dry-run');
    assert.equal(refused.status, 2, args.join(' '));
    assert.match(refused.stderr, /REFUSED/);
  }
});
