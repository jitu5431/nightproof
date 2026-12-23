import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { z } from 'zod';
import { readJson, readText } from '../src/evidence/files.js';
import {
  checkExport,
  checkReversible,
  differences,
  expectedSchema,
  type Expected,
} from '../src/export/check.js';
import { cleanText, HOME_RULE, restoreText, SESSION_RULE } from '../src/export/clean.js';
import { evidenceCommand } from '../src/export/command.js';
import { exportEvidence, manifestSchema, mappingPath } from '../src/export/export.js';
import { computeFacts } from '../src/export/facts.js';
import { scanFolder } from '../src/export/scan.js';
import { targetCommand } from '../src/target-cli.js';
import { digestTree } from '../src/target/checkout.js';
import { ASKED, evidenceFixture, HOME, KILLED, SESSION } from './helpers/evidence-fixture.js';
import { temporaryDirectory } from './helpers/fixtures.js';

function prepare(t: TestContext, interrupted = false) {
  const root = temporaryDirectory(t);
  const from = join(root, 'data');
  evidenceFixture(from, interrupted);
  const options = {
    campaign: 'demo-1',
    from,
    to: join(root, 'runs/demo-1'),
    home: HOME,
    privateDir: join(root, 'private'),
    replace: false,
  };
  return { root, from, options };
}

const expected: Expected = {
  expected: {
    experiments: { mutants: 4, killed: 1, survived: 2, invalid: 1 },
    detectionPercent: { all: { before: 33.33, after: 100 } },
    extraKilled: { total: 2, targeted: 1, sideEffect: 1 },
    window: { duration: '0:00:12', overrunSeconds: 3, workStartedAfterDeadline: 0 },
    sonarqube: { flaggedFunctions: { survived: 1, survivalPercent: 100, acceptedTests: 1 } },
    agents: { records: 1, toolCalls: 0, restricted: 1, models: ['model'] },
  },
  plannedEarlier: {
    note: 'fixture',
    mutants: [ASKED],
    killed: 0,
    survived: 1,
    modelCalls: 1,
    seconds: 1,
  },
  notRecomputable: ['something else'],
};

await test('an export is reproducible, cleaned, reversible and leaves its source alone', (t) => {
  const { root, from, options } = prepare(t);
  const before = digestTree(from);
  const manifest = exportEvidence(options);
  const first = digestTree(options.to);
  assert.throws(() => exportEvidence(options), /--replace/);
  exportEvidence({ ...options, replace: true });
  assert.deepEqual(digestTree(options.to), first);
  assert.deepEqual(digestTree(from), before);

  for (const path of Object.keys(first)) {
    const text = readText(join(options.to, path));
    assert.ok(!text.includes(HOME) && !text.includes(SESSION), path);
  }
  assert.deepEqual(manifest.totals.substitutions, { [HOME_RULE]: 16, [SESSION_RULE]: 2 });
  assert.ok(first['licences/LICENSE.mini']);
  assert.ok(first['sandbox/representative-profile.sb']);
  assert.ok(first['sonar/snap-1/snapshot.json']);
  assert.match(readText(join(options.to, 'NOTICE.md')), /mini: \[licences\/LICENSE\.mini\]/);
  const hidden = Object.keys(manifest.notExported);
  assert.ok(hidden.some((path) => path.endsWith('existing-1.json')));
  assert.ok(hidden.includes('campaigns/demo-1/processes.json'));
  assert.deepEqual(manifest.transientEntries, { sqlite: 2, work: 1 });

  const reversed = checkReversible(options.to, HOME, options.privateDir);
  assert.deepEqual(reversed.failed, []);
  assert.equal(reversed.restored, manifest.totals.files);
  assert.ok(checkReversible(options.to, '/Users/other', options.privateDir).failed.length > 0);
  assert.match(readText(mappingPath(options.privateDir, 'demo-1')), /session-001/);

  for (const change of [
    { to: join(from, 'inside') },
    { privateDir: join(options.to, 'private') },
    { to: join(root, 'small'), limits: { total: 10, file: 10 } },
  ])
    assert.throws(
      () => exportEvidence({ ...options, replace: true, ...change }),
      /may not|precautionary limit/,
    );
  assert.equal(existsSync(join(root, 'small')), false);
  assert.throws(
    () => exportEvidence({ ...options, replace: true, campaign: 'other' }),
    /No such campaign/,
  );
  symlinkSync(from, join(from, 'campaigns/demo-1/link'));
  assert.throws(() => exportEvidence({ ...options, replace: true }), /Not a regular file/);
});

await test('cleaning refuses what it could not undo', () => {
  const none = new Map<string, string>();
  const escaped = HOME.replaceAll('/', '\\/');
  const original = `~ ${HOME}/a "${escaped}\\/b" ~x ${HOME}`;
  const { text, rules, tildes } = cleanText(original, HOME, none);
  assert.equal(text, '~ ~/a "~\\/b" ~x ~');
  assert.equal(tildes, 'oheoh');
  const mapping = { sessions: {}, tildes: { file: tildes } };
  assert.equal(restoreText(text, rules, HOME, mapping, 'file'), original);
  assert.throws(() => cleanText(`${HOME}-other/x`, HOME, none), /only begins like/);
  assert.throws(() => cleanText(SESSION, HOME, none), /unknown session/);
  const known = new Map([[SESSION, 'session-001']]);
  assert.throws(() => cleanText(`session-001 ${SESSION}`, HOME, known), /already exists/);
});

await test('the checker recomputes the facts and proves each accepted test', (t) => {
  const { options } = prepare(t);
  exportEvidence(options);
  const report = checkExport(options.to, expected);
  assert.deepEqual(report.problems, []);
  assert.equal(report.passed, true);
  assert.equal(report.counts['acceptedTestsProven'], 1);
  assert.deepEqual(report.notRecomputable, ['something else']);
  assert.equal(checkExport(options.to, null).passed, true);
  const wrong = { ...expected, expected: { experiments: { mutants: 5 } } };
  assert.deepEqual(checkExport(options.to, wrong).problems, [
    'experiments.mutants: expected 5, computed 4',
  ]);
  assert.deepEqual(differences({ a: { b: 1 } }, null), ['a.b: expected 1, computed undefined']);
});

await test('a refused start, a takeover and one rerun are kept and told apart from repeats', (t) => {
  const { options } = prepare(t, true);
  const manifest = exportEvidence(options);
  const folder = `batches/demo-1-mini-b001/experiments/${KILLED}`;
  assert.deepEqual(
    manifest.files.filter((file) => file.category === 'interruption').map((file) => file.path),
    [
      'existing-1.json',
      'interrupted-1/interrupted.json',
      'interrupted-1/mutant.diff',
      'result.json',
    ].map((name) => `${folder}/${name}`),
  );
  const recovered: Expected = {
    expected: {
      supervisorStarts: {
        1: {
          firstSequence: 1,
          lastSequence: 3,
          preflightFailed: ['ac-power'],
          createdCampaign: false,
        },
        2: { firstSequence: 4, preflightFailed: [], createdCampaign: true, withStartOption: true },
        3: { withStartOption: false, preflightChecks: 0 },
      },
      window: { starts: 1, supervisorAlive: null },
      completedExperiments: {
        total: 6,
        existingSuite: 4,
        remeasurements: 2,
        duplicates: 0,
        startedAgainAfterEnd: 0,
      },
      interruptions: { supervisorLost: 1, lockTakeovers: 1, preserved: 1, restarts: 0 },
      recovery: {
        11: { kind: 'experiment-start', attempt: 1 },
        12: { kind: 'supervisor-lost', supervisorPid: 10 },
        14: { kind: 'lock-takeover', pid: 20, previousPid: 10 },
        17: { kind: 'experiment-start', attempt: 2 },
        18: { kind: 'experiment-end', outcome: 'killed' },
      },
    },
    notRecomputable: [],
  };
  assert.deepEqual(checkExport(options.to, recovered).problems, []);
  assert.deepEqual(checkReversible(options.to, HOME, options.privateDir).failed, []);

  const log = join(options.to, 'campaign-events.jsonl');
  const original = readText(log);
  const problemsWith = (change: (text: string) => string): string => {
    const changed = change(original);
    assert.notEqual(changed, original);
    writeFileSync(log, changed);
    return checkExport(options.to, recovered).problems.join('\n');
  };
  const line = (sequence: number): string => original.split('\n')[sequence - 1] ?? '';
  // The same experiment ends twice.
  const twice = problemsWith((text) => text.replace(line(17), line(18)));
  assert.match(twice, /an experiment completed twice/);
  assert.match(twice, /duplicates: expected 0, computed 1/);
  assert.match(twice, /was not run again/);
  assert.match(
    problemsWith((text) => text.replaceAll('interrupted-1', 'interrupted-2')),
    /interrupted evidence is missing/,
  );
  writeFileSync(log, original);
  const result = join(options.to, folder, 'result.json');
  writeFileSync(result, readText(result).replace('killed', 'survived'));
  assert.match(checkExport(options.to, null).problems.join(), /result of the rerun differs/);
});

await test('every kind of tampering is found', (t) => {
  const { options } = prepare(t);
  const attempt = `batches/demo-1-mini-b001/experiments/${ASKED}/attempt-1`;
  const problemsAfter = (path: string, change: (text: string) => string): string => {
    exportEvidence({ ...options, replace: true });
    const file = join(options.to, path);
    const text = readText(file);
    const changed = change(text);
    assert.notEqual(changed, text, path);
    writeFileSync(file, changed);
    const { problems, passed } = checkExport(options.to, null);
    assert.equal(passed, false);
    return problems.join('\n');
  };
  const events = 'campaign-events.jsonl';
  const swap = (from: string, to: string) => (text: string) => text.replace(from, to);
  assert.match(problemsAfter(events, swap('"sequence":3', '"sequence":9')), /sequence is broken/);
  assert.match(problemsAfter(events, swap('T00:00:05', 'T00:00:01')), /earlier than/);
  assert.match(
    problemsAfter(events, swap('"outcome":"killed"', '"outcome":"survived"')),
    /differs from the event log/,
  );
  assert.match(problemsAfter('campaign-summary.json', swap('14', '13')), /counts other events/);
  const cases: [string, string, string, RegExp][] = [
    ['generated-original-2', '"exitCode": 0', '"exitCode": 1', /has another result/],
    ['generated-original-1', '"timedOut": false', '"timedOut": true', /did not finish/],
    ['generated-original-3', '"timeouts": []', '"timeouts": ["x"]', /test timeout/],
    ['generated-mutant-1', '"collectionErrors": []', '"collectionErrors": ["x"]', /collection/],
    ['generated-mutant-2', '"failed": 1', '"failed": 0', /other counts/],
    ['generated-mutant-2', '"sourceIntact": true', '"sourceIntact": false', /intended copy/],
    ['generated-mutant-1', '/usr/bin/sandbox-exec', '/bin/sh', /did not run in the sandbox/],
    ['generated-mutant-1', 'a'.repeat(64), '', /no sandbox profile hash/],
    ['generated-mutant-1', 'tests/test_nightproof_a.py', 'x', /did not run the test/],
    ['complete-original', '"outcomesHash": "', '"outcomesHash": "0', /had other outcomes/],
  ];
  for (const [name, from, to, found] of cases)
    assert.match(problemsAfter(`${attempt}/cases/${name}.json`, swap(from, to)), found);
  assert.match(problemsAfter(`${attempt}/candidate.py`, swap('True', 'None')), /its verdict/);
  assert.match(
    problemsAfter(`batches/demo-1-mini-b001/patches/${ASKED}.patch`, (text) => `${text}x`),
    /patch differs/,
  );
  assert.match(
    problemsAfter('batches/demo-1-mini-b001/remeasure/r-1/result.json', swap('killed', 'invalid')),
    /remeasurements and the event log differ/,
  );
  exportEvidence({ ...options, replace: true });
  writeFileSync(join(options.to, 'extra.txt'), 'x');
  assert.match(checkExport(options.to, null).problems.join(), /extra\.txt: not in the manifest/);
  exportEvidence({ ...options, replace: true });
  writeFileSync(join(options.to, events), readText(join(options.to, events)).slice(0, -1));
  assert.throws(() => computeFacts(options.to), /complete line/);
});

await test('the scan finds secrets and private values without repeating them', (t) => {
  const root = temporaryDirectory(t);
  mkdirSync(join(root, 'licences'));
  // Assembled here, so that this file itself holds nothing that looks like a credential.
  const secrets = [
    ['sk', 'ant', 'x'.repeat(20)].join('-'),
    ['ghp', 'x'.repeat(30)].join('_'),
    ['AK', 'IA', 'A'.repeat(16)].join(''),
    ['Bearer', 'x'.repeat(20)].join(' '),
    ['-----BEGIN', 'PRIVATE', 'KEY'].join(' '),
    ['password', `"${'x'.repeat(9)}"`].join(' = '),
    ['"account', 'id": 1'].join('_'),
    '/Users/someone/file',
    SESSION,
    'person@private.invalid',
    'LocalName',
  ];
  writeFileSync(join(root, 'a.txt'), secrets.join('\n'));
  writeFileSync(join(root, 'licences/LICENSE.mini'), 'author@upstream.invalid');
  writeFileSync(join(root, 'b.txt'), 'mailto:me@example.com');
  const local = { home: '/nowhere', username: 'localname', emails: ['person@private.invalid'] };
  const report = scanFolder(root, local);
  assert.equal(report.files, 3);
  assert.deepEqual([...new Set(report.findings.map((item) => item.line))].length, secrets.length);
  assert.ok(report.findings.every((item) => item.path === 'a.txt'));
  assert.equal(Object.values(report.allowed).length, 2);
  // Reviewed upstream test data is allowed only where that target's tests are quoted.
  mkdirSync(join(root, 'x-boltons-b001'));
  mkdirSync(join(root, 'x-dateutil-b001'));
  writeFileSync(join(root, 'x-boltons-b001/a.txt'), 'http://user@tmp.com');
  writeFileSync(join(root, 'x-dateutil-b001/a.txt'), 'http://user@tmp.com');
  assert.deepEqual(
    scanFolder(root, local)
      .findings.filter((item) => item.path !== 'a.txt')
      .map((item) => item.path),
    ['x-dateutil-b001/a.txt'],
  );
  const printed = JSON.stringify(report);
  for (const secret of secrets) assert.ok(!printed.includes(secret));
});

await test('the evidence commands work together and refuse misuse', async (t) => {
  const { root, from, options } = prepare(t);
  const env = { NIGHTPROOF_DATA_DIR: join(root, 'local') };
  const none = { replace: false };
  const run = (status: string) => (_command: string, args: string[]) => {
    if (args[0] === 'config') return Promise.reject(new Error('no email'));
    return Promise.resolve(args[0] === 'status' ? status : 'abc');
  };
  const call = (args: string[], more: object = none, status = '') =>
    evidenceCommand(args, { ...none, ...more }, env, run(status));
  const previous = process.exitCode;
  t.after(() => {
    process.exitCode = previous;
  });
  assert.match((await call(['export', 'demo-1'], { from, to: options.to })) ?? '', /"files"/);
  assert.match((await call(['check', options.to])) ?? '', /"passed": true/);
  writeFileSync(`${options.to}.facts.json`, JSON.stringify({ ...expected, expected: { x: 1 } }));
  assert.match((await call(['check', options.to])) ?? '', /"passed": false/);
  await assert.rejects(call(['restore-check', options.to], none, ' M src/a.ts'), /Commit/);
  // The fixture's home is not this user's, so nothing was replaced and everything is a copy.
  assert.match((await call(['restore-check', options.to])) ?? '', /"checkerCommit": "abc"/);
  assert.equal(existsSync(join(options.to, 'REVERSIBILITY.json')), true);
  assert.match((await call(['scan', options.to])) ?? '', /home-folder/);
  for (const [args, more] of [
    [['export', 'demo-1'], none],
    [['check', options.to], { replace: true }],
    [['unknown', options.to], none],
    [['check'], none],
  ] as [string[], object][])
    assert.equal(await call(args, more), null);
  await assert.rejects(targetCommand(['evidence', 'check'], env), /Usage/);
});

await test('the committed evidence passes its own checks', () => {
  const runs = resolve('runs');
  const folders = existsSync(runs)
    ? readdirSync(runs).filter((name) => existsSync(join(runs, name, 'MANIFEST.json')))
    : [];
  const executed = new Map<string, Set<string>>();
  for (const name of folders) {
    const folder = join(runs, name);
    const report = checkExport(folder, readJson(`${folder}.facts.json`, expectedSchema));
    assert.deepEqual(report.problems, []);
    const { files } = readJson(join(folder, 'MANIFEST.json'), manifestSchema);
    const manifests = files.filter((file) => /^batches\/[^/]+\/manifest\.json$/.test(file.path));
    const planned = z.object({ mutants: z.array(z.object({ id: z.string() })) });
    const ids = manifests.flatMap((file) =>
      readJson(join(folder, file.path), planned).mutants.map((mutant) => mutant.id),
    );
    for (const [other, earlier] of executed)
      assert.equal(ids.filter((id) => earlier.has(id)).length, 0, `${name} repeats ${other}`);
    executed.set(name, new Set(ids));
  }
  if (folders.length > 0) assert.deepEqual(scanFolder(runs, {}).findings, []);
});
