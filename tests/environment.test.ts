import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { testEnvironment } from '../src/execution/environment.js';
import { temporaryDirectory } from './helpers/fixtures.js';

await test('test subprocesses get only the allowlist and a throwaway home', (t) => {
  const home = temporaryDirectory(t);
  const old = process.env['NIGHTPROOF_TEST_FAKE_SECRET'];
  process.env['NIGHTPROOF_TEST_FAKE_SECRET'] = 'synthetic-not-a-credential';
  t.after(() => {
    if (old === undefined) delete process.env['NIGHTPROOF_TEST_FAKE_SECRET'];
    else process.env['NIGHTPROOF_TEST_FAKE_SECRET'] = old;
  });
  const env = testEnvironment(home);
  assert.equal(env['HOME'], home);
  assert.equal(env['PYTEST_DISABLE_PLUGIN_AUTOLOAD'], '1');
  assert.equal(env['NIGHTPROOF_TEST_FAKE_SECRET'], undefined);
  const child = spawnSync(
    process.execPath,
    ['-e', 'console.log(process.env.NIGHTPROOF_TEST_FAKE_SECRET === undefined)'],
    {
      env,
      encoding: 'utf8',
      timeout: 1000,
    },
  );
  assert.equal(child.status, 0);
  assert.equal(child.stdout.trim(), 'true');
});
