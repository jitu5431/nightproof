import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { testEnvironment } from '../src/execution/environment.js';

const coverage = process.argv.includes('--coverage');
if (process.argv.slice(2).some((arg) => arg !== '--coverage'))
  throw new Error('Unknown test option');
const home = mkdtempSync(join(tmpdir(), 'nightproof-tests-'));
try {
  const files = readdirSync('tests')
    .filter((name) => name.endsWith('.test.ts'))
    .sort()
    .map((name) => join('tests', name));
  if (files.length === 0) throw new Error('No tests found');
  if (coverage) mkdirSync('coverage', { recursive: true });
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      'tsx',
      '--test',
      '--test-concurrency=1',
      ...(coverage
        ? [
            '--experimental-test-coverage',
            '--test-coverage-include=src/**/*.ts',
            '--test-coverage-lines=90',
            '--test-coverage-branches=85',
            '--test-coverage-functions=90',
            '--test-reporter=spec',
            '--test-reporter-destination=stdout',
            '--test-reporter=lcov',
            '--test-reporter-destination=coverage/lcov.info',
          ]
        : []),
      ...files,
    ],
    // Only a guard against a hang; hosted runners need about two minutes for the whole suite.
    { env: testEnvironment(home), stdio: 'inherit', timeout: 300000, killSignal: 'SIGKILL' },
  );
  if (result.error)
    console.error('TypeScript test runner could not complete:', result.error.message);
  process.exitCode = result.status === 0 && !result.error && !result.signal ? 0 : 1;
} finally {
  rmSync(home, { recursive: true, force: true });
}
