import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import { acquireRunLock, atomicWrite, readText } from '../src/evidence/files.js';
import { candidateSchema, planSchema, type TestCaseEvidence } from '../src/experiment/contracts.js';
import {
  allPassed,
  assertionKilled,
  executeCase,
  pythonJson,
  structurallyValid,
} from '../src/experiment/python.js';
import { temporaryDirectory } from './helpers/fixtures.js';

const source = readText('samples/eligibility/eligibility.py');
const tests = readText('samples/eligibility/test_eligibility.py');
const generated =
  'from eligibility import is_eligible\n\ndef test_fixture_boundary():\n    assert is_eligible(18)\n';

await test('independent verifier distinguishes the exact assertion from unrelated or malformed failures', async (t) => {
  const directory = temporaryDirectory(t);
  const candidate = await pythonJson('validate', { testSource: generated }, candidateSchema);
  const plan = await pythonJson('plan', { source }, planSchema);
  const original = await executeCase({
    directory,
    name: 'original',
    source,
    tests,
    generated,
    selection: [candidate.testId],
    timeoutMs: 10000,
  });
  assert.equal(allPassed(original, [candidate.testId]), true);
  assert.equal(allPassed(original, ['different-test']), false);
  const mutant = await executeCase({
    directory,
    name: 'mutant',
    source: plan.mutated,
    tests,
    generated,
    selection: [candidate.testId],
    timeoutMs: 10000,
  });
  assert.equal(assertionKilled(mutant, candidate), true);
  assert.equal(assertionKilled(original, candidate), false);
  assert.equal(assertionKilled(mutant, { ...candidate, assertionLine: 99 }), false);
  assert.equal(assertionKilled(mutant, { ...candidate, testId: 'wrong-test' }), false);
  const edit = (operation: (value: TestCaseEvidence) => void): TestCaseEvidence => {
    const copy = structuredClone(mutant);
    operation(copy);
    return copy;
  };
  for (const broken of [
    edit((value) => {
      value.report = null;
    }),
    edit((value) => {
      value.sourceIntact = false;
    }),
    edit((value) => {
      value.command.timedOut = true;
    }),
    edit((value) => {
      value.command.outputLimitExceeded = true;
    }),
    edit((value) => {
      value.command.signal = 'SIGKILL';
    }),
    edit((value) => {
      value.command.spawnError = 'ENOENT';
    }),
    edit((value) => {
      if (value.report) value.report.exitCode = 0;
    }),
    edit((value) => {
      value.report?.collectionErrors.push('syntax error');
    }),
    edit((value) => {
      value.report?.nodeIds.push(candidate.testId);
    }),
    edit((value) => {
      value.report?.reports.pop();
    }),
  ])
    assert.equal(structurallyValid(broken), false);
  for (const broken of [
    edit((value) => {
      const call = value.report?.reports[1];
      if (call) call.exceptionType = 'ImportError';
    }),
    edit((value) => {
      const call = value.report?.reports[1];
      if (call) call.outcome = 'skipped';
    }),
    edit((value) => {
      const call = value.report?.reports[1];
      if (call) call.phase = 'setup';
    }),
    edit((value) => {
      const call = value.report?.reports[1];
      if (call) call.path = 'unrelated.py';
    }),
    edit((value) => {
      const setup = value.report?.reports[0];
      if (setup) setup.outcome = 'failed';
    }),
  ])
    assert.equal(assertionKilled(broken, candidate), false);
});

await test('real syntax/import errors, skipped tests and source writes never count as kills', async (t) => {
  const directory = temporaryDirectory(t);
  const base = { directory, source, timeoutMs: 10000, selection: ['test_eligibility.py'] };
  for (const [name, testSource] of [
    ['syntax', 'def broken(:\n'],
    ['import', 'import nonexistent_nightproof_module\n'],
    ['skip', 'import pytest\n\n@pytest.mark.skip\ndef test_disabled():\n    assert False\n'],
    ['write', "def test_changes_source():\n    open('eligibility.py', 'w').write('changed')\n"],
  ]) {
    assert.ok(name && testSource);
    const evidence = await executeCase({ ...base, name, tests: testSource });
    assert.equal(allPassed(evidence), false);
    assert.equal(assertionKilled(evidence), false);
    if (name === 'write') assert.equal(evidence.sourceIntact, false);
  }
  const timeout = await executeCase({
    ...base,
    name: 'timeout',
    timeoutMs: 100,
    tests: 'import time\n\ndef test_waits():\n    time.sleep(10)\n',
  });
  assert.equal(timeout.command.timedOut, true);
  assert.equal(allPassed(timeout), false);
});

await test('case cache reuses evidence only for identical inputs; locks prevent duplicate workers', async (t) => {
  const directory = temporaryDirectory(t);
  const input = {
    directory,
    name: 'baseline',
    source,
    tests,
    selection: ['test_eligibility.py'],
    timeoutMs: 10000,
  };
  const first = await executeCase(input);
  const [young, old] = first.report?.nodeIds ?? [];
  assert.ok(young && old);
  assert.equal(allPassed(first, [young, old]), true);
  assert.equal(allPassed(first, [old, young]), true);
  for (const ids of [[], [young], [young, young], [young, 'other'], [young, old, old]])
    assert.equal(allPassed(first, ids), false);
  assert.deepEqual(await executeCase(input), first);
  await assert.rejects(executeCase({ ...input, tests: `${tests}\n` }), /inputs changed/);
  await assert.rejects(executeCase({ ...input, name: '../escape' }), /case name/);
  const release = acquireRunLock(directory);
  assert.throws(() => acquireRunLock(directory), /active owner/);
  release();
  acquireRunLock(directory)();
  atomicWrite(join(directory, 'cases/baseline.json'), '{}');
  await assert.rejects(executeCase(input));
});
