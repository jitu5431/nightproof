import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseConfig } from '../src/config.js';
import { testEnvironment } from '../src/execution/environment.js';

const driver = process.argv.includes('--driver');
const home = mkdtempSync(join(tmpdir(), 'nightproof-python-'));
try {
  mkdirSync('coverage', { recursive: true });
  const result = spawnSync(
    resolve('.venv/bin/python'),
    [
      '-m',
      'pytest',
      '-p',
      'pytest_cov',
      '--cov',
      '--cov-report=term-missing',
      ...(driver
        ? [
            '--cov-config=python/driver-coverage.ini',
            '--cov-report=xml:coverage/python-driver.xml',
            'tests/python',
          ]
        : ['--cov-report=xml:coverage/python.xml', '--junitxml=coverage/python-junit.xml']),
    ],
    {
      cwd: process.cwd(),
      env: testEnvironment(home),
      stdio: 'inherit',
      timeout: parseConfig().experimentTimeoutMs,
      killSignal: 'SIGKILL',
    },
  );
  if (result.error)
    console.error('Python baseline could not complete; verify .venv and timeout configuration.');
  process.exitCode = result.status === 0 && !result.error && !result.signal ? 0 : 1;
} finally {
  rmSync(home, { recursive: true, force: true });
}
