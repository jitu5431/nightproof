import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { atomicWrite, readText, writeJson } from '../src/evidence/files.js';
import type { CommandResult } from '../src/execution/process.js';
import {
  generationPrompt,
  modelRoute,
  parseGeneration,
  recoverStoragePreflight,
  tirionGenerator,
  tirionPrompt,
  usageNumbers,
} from '../src/integrations/tirion.js';
import { temporaryDirectory } from './helpers/fixtures.js';

// Explicit unit fixture only. No model call is made by this suite.
const code =
  'from eligibility import is_eligible\n\ndef test_fixture():\n    assert is_eligible(18)\n';
function result(stdout: string, exitCode = 0): CommandResult {
  return {
    command: ['fixture-only'],
    cwd: '/test-fixture',
    startedAt: '2026-01-01T00:00:00.000Z',
    finishedAt: '2026-01-01T00:00:01.000Z',
    durationMs: 1000,
    exitCode,
    signal: null,
    timedOut: false,
    outputLimitExceeded: false,
    spawnError: null,
    stdout,
    stderr: '',
  };
}
const success = JSON.stringify({
  final_text: code,
  outcome: { status: 'completed' },
  exit_code: 0,
  exit_classification: 'success',
  model_steps: 1,
  tools: { calls: 0 },
  effective_restrictions: {
    deny_patterns: ['*'],
    max_model_requests: 1,
    no_subagents: true,
    no_memory_auto_save: true,
  },
  usage: { input_tokens: 123, output_tokens: 12, credential: 'not-persisted' },
});

await test('Tirion prompt carries the rule/source/tests and the result parser requires terminal success', () => {
  const prompt = generationPrompt('source-fixture', 'test-fixture');
  assert.match(prompt, /18, inclusive/);
  assert.match(prompt, /source-fixture/);
  assert.match(prompt, /test-fixture/);
  assert.match(prompt, /Do not use tools/);
  assert.equal(parseGeneration(success).source, code);
  assert.equal(parseGeneration(success).origin, 'tirion');
  assert.deepEqual(parseGeneration(success).usage, {
    'usage.input_tokens': 123,
    'usage.output_tokens': 12,
    'effective_restrictions.max_model_requests': 1,
  });
  assert.equal(
    parseGeneration(
      success.replace(JSON.stringify(code), JSON.stringify(`\`\`\`python\n${code}\`\`\``)),
    ).source,
    code,
  );
  assert.throws(() => parseGeneration('not json'));
  assert.throws(() => parseGeneration(success.replace('completed', 'incomplete')));
  assert.throws(() => parseGeneration(success.replace('"calls":0', '"calls":1')));
  assert.throws(() => parseGeneration(success.replace('["*"]', '[]')));
  assert.deepEqual(usageNumbers(null), {});
  assert.deepEqual(usageNumbers({ usage: { invalid: Infinity }, unrelated: 3 }), {});
  assert.deepEqual(usageNumbers({ usage: { tokens: 1 } }, '', 13), {});
});

await test('bounded generator runs once, stores the command and replays without calling again', async (t) => {
  const directory = temporaryDirectory(t);
  let calls = 0;
  const generate = tirionGenerator((options) => {
    calls++;
    assert.equal(options.command, 'tirion');
    assert.equal(options.timeoutMs, 100000);
    assert.ok(options.args.includes('--deny-tool') && options.args.includes('*'));
    assert.ok(options.args.includes('--no-subagents'));
    assert.equal(options.env['NIGHTPROOF_GENERATION_CHILD'], '1');
    assert.equal(options.env['SONAR_TOKEN'], undefined);
    return Promise.resolve(result(success));
  });
  const request = { directory, source: 'fixture-source', tests: 'fixture-tests' };
  assert.equal((await generate(request)).source, code);
  assert.equal((await generate(request)).source, code);
  assert.equal(calls, 1);
  assert.match(readText(join(directory, 'generation.prompt.txt')), /fixture-source/);
  assert.ok(existsSync(join(directory, 'generation.started.json')));
  await assert.rejects(generate({ ...request, source: 'changed' }), /input changed/);
});

await test('an explicit model is passed as documented flags and malformed names are refused', async (t) => {
  let args: string[] = [];
  const generate = tirionPrompt((options) => {
    args = options.args;
    return Promise.resolve(result(success));
  }, 'some-plan/model-1.5');
  await generate({ directory: temporaryDirectory(t), prompt: 'fixture', maxOutputTokens: 700 });
  assert.deepEqual(args.slice(-4), [
    '--build-provider-profile',
    'some-plan',
    '--build-base-model',
    'model-1.5',
  ]);
  assert.equal(args[args.indexOf('--max-output-tokens') + 1], '700');
  assert.ok(args.includes('--deny-tool') && args.includes('--no-subagents'));
  assert.deepEqual(modelRoute(undefined), []);
  for (const name of ['', 'model', '--flag/model', 'a/b/c', 'a/--b', 'a b/c'])
    assert.throws(() => modelRoute(name), /provider-profile/);
});

await test('uncertain outcomes, recursion and failed commands never silently retry', async (t) => {
  const directory = temporaryDirectory(t);
  let calls = 0;
  const generate = tirionGenerator(() => {
    calls++;
    return Promise.resolve(result('{}', 1));
  });
  const request = { directory, source: 'fixture-source', tests: 'fixture-tests' };
  atomicWrite(join(directory, 'generation.started.json'), '{}');
  await assert.rejects(generate(request), /uncertain/);
  assert.equal(calls, 0);
  const previous = process.env['NIGHTPROOF_GENERATION_CHILD'];
  process.env['NIGHTPROOF_GENERATION_CHILD'] = '1';
  try {
    await assert.rejects(generate(request), /Recursive/);
  } finally {
    if (previous === undefined) delete process.env['NIGHTPROOF_GENERATION_CHILD'];
    else process.env['NIGHTPROOF_GENERATION_CHILD'] = previous;
  }
  const failedRequest = { ...request, directory: temporaryDirectory(t) };
  await assert.rejects(generate(failedRequest), /generation blocked/);
  await assert.rejects(generate(failedRequest), /generation blocked/);
  assert.equal(calls, 1);
});

await test('preflight recovery archives the proven zero-step failure once; other failures stay blocked', (t) => {
  const directory = temporaryDirectory(t);
  const proof = JSON.stringify({
    model_steps: 0,
    exit_classification: 'failure',
    outcome: { status: 'failed' },
    error: 'tool error: could not open storage-admission lock /fixture',
  });
  writeJson(join(directory, 'generation.command.json'), result(proof, 1));
  writeJson(join(directory, 'generation.started.json'), { started: true });
  recoverStoragePreflight(directory);
  assert.ok(existsSync(join(directory, 'generation.preflight-failure.json')));
  assert.ok(existsSync(join(directory, 'generation.preflight-started.json')));
  assert.equal(existsSync(join(directory, 'generation.command.json')), false);
  assert.throws(() => {
    recoverStoragePreflight(directory);
  }, /already attempted/);
  for (const response of [
    proof.replace('model_steps":0', 'model_steps":1'),
    proof.replace('could not open storage-admission lock', 'authentication failed'),
  ]) {
    const other = temporaryDirectory(t);
    writeJson(join(other, 'generation.command.json'), result(response, 1));
    assert.throws(() => {
      recoverStoragePreflight(other);
    });
  }
});
