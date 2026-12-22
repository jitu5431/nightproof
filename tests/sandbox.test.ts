import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { canonicalPath, readText } from '../src/evidence/files.js';
import {
  defaultSandbox,
  linksOnPath,
  SANDBOX_EXEC,
  sandboxProfile,
  type SandboxPolicy,
} from '../src/execution/sandbox.js';
import { PROJECT_ROOT, PYTHON } from '../src/experiment/python.js';
import { targetCommand } from '../src/target-cli.js';
import { PinnedTarget } from '../src/target/checkout.js';
import { proveSandbox } from '../src/target/proof.js';
import { temporaryDirectory } from './helpers/fixtures.js';
import { sandboxWorks, targetFixture } from './helpers/target-fixture.js';

await test('the profile denies by default and only makes the disposable copy writable', (t) => {
  const copy = join(canonicalPath(temporaryDirectory(t)), 'with "quote"');
  mkdirSync(copy);
  const policy = defaultSandbox('/data');
  const profile = sandboxProfile(policy, {
    copy,
    python: PYTHON,
    driver: join(PROJECT_ROOT, 'python'),
  });
  assert.match(profile, /^\(version 1\)\n\(deny default\)/);
  const writable = [...profile.matchAll(/\(allow file-write\*\n([^)]*)\)/g)];
  assert.deepEqual(
    writable.map((match) => match[1]?.trim()),
    [`(subpath ${JSON.stringify(copy)}`],
  );
  assert.ok(!/allow network/.test(profile));
  // Later rules win, so the denials must follow Apple's base profile and the allowances.
  const last = profile.lastIndexOf('(deny file-read* file-write*');
  assert.ok(profile.indexOf('(import "system.sb")') < profile.indexOf('(deny network*)'));
  assert.ok(last > profile.lastIndexOf('(allow '));
  for (const name of ['.ssh', '.aws', '.config', '.tirion', '.gitconfig', '.netrc', 'Keychains'])
    assert.ok(profile.includes(`${name}"`, last), name);
  for (const path of [join(PROJECT_ROOT, '.env'), '/data/state.sqlite'])
    assert.ok(profile.includes(`"${path}"`, last), path);
  assert.throws(() =>
    sandboxProfile(
      { ...policy, sensitive: ['/line\nbreak'] },
      { copy, python: PYTHON, driver: join(PROJECT_ROOT, 'python') },
    ),
  );
});

await test('every interpreter link is resolvable, but its directory stays unreadable', (t) => {
  const root = canonicalPath(temporaryDirectory(t));
  const at = (...parts: string[]): string => join(root, ...parts);
  for (const directory of ['copy', 'venv/bin', 'shims', 'store/python-3.12.1/bin'])
    mkdirSync(at(directory), { recursive: true });
  writeFileSync(at('store/python-3.12.1/bin/python3.12'), '');
  // The layout that made the first real proof fail: file links and a version directory link.
  symlinkSync('python-3.12.1', at('store/python-3.12'));
  symlinkSync(at('store/python-3.12/bin/python3.12'), at('shims/python3.12'));
  symlinkSync(at('shims/python3.12'), at('venv/bin/python3.12'));
  symlinkSync('python3.12', at('venv/bin/python'));
  const links = ['venv/bin/python', 'venv/bin/python3.12', 'shims/python3.12', 'store/python-3.12'];
  assert.deepEqual(
    linksOnPath(at('venv/bin/python')),
    links.map((link) => at(link)),
  );
  const profile = sandboxProfile(defaultSandbox(root), {
    copy: at('copy'),
    python: at('venv/bin/python'),
    driver: join(PROJECT_ROOT, 'python'),
  });
  const metadata = /\(allow file-read-metadata\n([^]*?)\)\)\n/.exec(profile)?.[1] ?? '';
  for (const path of [...links, 'shims', 'store'])
    assert.ok(metadata.includes(`(literal "${at(path)}"`), path);
  for (const path of ['shims', 'shims/python3.12', 'store', 'store/python-3.12'])
    assert.ok(!profile.includes(`(subpath "${at(path)}")`), path);
  symlinkSync('loop-b', at('loop-a'));
  symlinkSync('loop-a', at('loop-b'));
  assert.throws(() => linksOnPath(at('loop-a')), /Circular/);
});

await test(
  'macOS compiles the generated profile',
  { skip: existsSync(SANDBOX_EXEC) ? false : 'sandbox-exec exists only on macOS' },
  (t) => {
    const copy = canonicalPath(temporaryDirectory(t));
    const paths = { copy, python: PYTHON, driver: join(PROJECT_ROOT, 'python') };
    const status = (policy: SandboxPolicy): number | null =>
      spawnSync(SANDBOX_EXEC, ['-p', sandboxProfile(policy, paths), '/usr/bin/true']).status;
    const policy = defaultSandbox(copy);
    // 71: compiled, then refused to start a program that the profile does not allow. 65: invalid.
    assert.equal(status(policy), 71);
    assert.equal(status({ ...policy, extraRules: '(allow no-such-operation)' }), 65);
  },
);

await test('a sandbox that cannot start never falls back to an unconfined run', async (t) => {
  const root = canonicalPath(temporaryDirectory(t));
  const target = new PinnedTarget(targetFixture(root), root, PYTHON);
  await target.setup('/usr/bin:/bin');
  const policy = { ...defaultSandbox(root), wrapper: join(root, 'missing-wrapper') };
  const proof = await proveSandbox(target, join(root, 'proof'), policy);
  assert.equal(proof.passed, false);
  const suite = proof.checks.find((check) => check.name === 'the ordinary existing suite');
  assert.match(suite?.observed ?? '', /sandbox did not start/);
  for (const check of proof.checks.filter((item) => item.name.startsWith('fails closed')))
    assert.equal(check.passed, true, check.name);
  assert.match(readText(join(root, 'proof/cases/existing-suite.sb')), /deny default/);
  assert.ok(existsSync(join(root, 'proof/sandbox-proof.json')));
  await assert.rejects(
    targetCommand(['sandbox-proof', 'boltons', 'proof'], {
      NIGHTPROOF_DATA_DIR: join(root, 'no-target'),
    }),
  );
});

await test(
  'under the real profile, network, outside writes and sensitive reads fail and the suite passes',
  { skip: sandboxWorks ? false : 'sandbox-exec cannot start here' },
  async (t) => {
    const root = canonicalPath(temporaryDirectory(t));
    const target = new PinnedTarget(targetFixture(root), root, PYTHON);
    await target.setup('/usr/bin:/bin');
    const proof = await proveSandbox(target, join(root, 'proof'), defaultSandbox(root));
    assert.deepEqual(
      proof.checks.filter((check) => !check.passed),
      [],
    );
    assert.equal(proof.passed, true);
  },
);
