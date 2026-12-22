import assert from 'node:assert/strict';
import test from 'node:test';
import { runCommand, commandSucceeded, sanitizeText } from '../src/execution/process.js';
import { testEnvironment } from '../src/execution/environment.js';
import { temporaryDirectory } from './helpers/fixtures.js';

await test('bounded processes capture actual output, stdin, timing and redacted stderr', async (t) => {
  const cwd = temporaryDirectory(t);
  const result = await runCommand({
    command: process.execPath,
    args: [
      '-e',
      "process.stdin.on('data', (chunk) => process.stdout.write(chunk));\nconsole.error('password=synthetic-secret');",
    ],
    cwd,
    env: testEnvironment(cwd),
    timeoutMs: 2000,
    input: 'evidence',
  });
  assert.equal(commandSucceeded(result), true);
  assert.equal(result.stdout, 'evidence');
  assert.equal(result.stderr.includes('synthetic-secret'), false);
  assert.ok(result.durationMs >= 0);
  assert.ok(Date.parse(result.finishedAt) >= Date.parse(result.startedAt));
  assert.equal(sanitizeText('Bearer fixture-credential').includes('fixture-credential'), false);
});

await test('timeouts and output overflow kill the process group and cannot count as success', async (t) => {
  const cwd = temporaryDirectory(t);
  const base = { command: process.execPath, cwd, env: testEnvironment(cwd) };
  const timedOut = await runCommand({
    ...base,
    args: ['-e', 'setInterval(() => {}, 1000);'],
    timeoutMs: 150,
  });
  assert.equal(timedOut.timedOut, true);
  assert.equal(timedOut.signal, 'SIGKILL');
  assert.equal(commandSucceeded(timedOut), false);
  const overflow = await runCommand({
    ...base,
    args: ['-e', "process.stdout.write('x'.repeat(8192));\nsetInterval(() => {}, 1000);"],
    timeoutMs: 2000,
    maxOutputBytes: 16,
  });
  assert.equal(overflow.outputLimitExceeded, true);
  assert.equal(overflow.stdout.length, 16);
  assert.equal(commandSucceeded(overflow), false);
});

await test('spawn failures, failed exits and invalid limits fail closed', async (t) => {
  const cwd = temporaryDirectory(t);
  const options = {
    command: '/nightproof-nonexistent-executable',
    args: [],
    cwd,
    env: testEnvironment(cwd),
    timeoutMs: 1000,
  };
  const missing = await runCommand(options);
  assert.equal(missing.spawnError, 'ENOENT');
  assert.equal(commandSucceeded(missing), false);
  const failed = await runCommand({
    ...options,
    command: process.execPath,
    args: ['-e', 'process.exit(2);'],
  });
  assert.equal(failed.exitCode, 2);
  assert.equal(commandSucceeded(failed), false);
  await assert.rejects(runCommand({ ...options, timeoutMs: 0 }), /timeout/);
  await assert.rejects(runCommand({ ...options, maxOutputBytes: 0 }), /output bound/);
});
