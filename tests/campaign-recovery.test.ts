import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readdirSync } from 'node:fs';
import { hostname } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { readEvents, summarize, type CampaignEvent } from '../src/campaign/events.js';
import { UncertainOrphanError } from '../src/campaign/integrity.js';
import { CampaignLedger } from '../src/campaign/ledger.js';
import { acquireLock, type LockOptions } from '../src/campaign/lock.js';
import {
  endOwnedOrphans,
  ownIdentity,
  readProcess,
  readProcesses,
} from '../src/campaign/processes.js';
import { recordedSpawns } from '../src/campaign/spawns.js';
import { restartRefusal, supervise } from '../src/campaign/supervisor.js';
import { readText, writeJson } from '../src/evidence/files.js';
import { TARGET_DRIVER } from '../src/target/cases.js';
import {
  campaignFixture,
  fixtureRuntime,
  HOLD_POINTS,
  holdMarker,
  LOOPS_TESTS,
  processesReadable,
  systemReader,
} from './helpers/campaign-fixture.js';
import { temporaryDirectory } from './helpers/fixtures.js';

const real = { skip: !processesReadable && 'process information cannot be read here' };
/** A sandbox's own `ps` shortens the command of an orphan, which is then rightly refused. */
const exact = {
  skip: !(processesReadable && systemReader) && 'full command lines of orphans are hidden here',
};
const SMALL = 'def both(a, b):\n    return a > 0 and b > 0\n';
const SMALL_TESTS =
  'from mini.limits import both\n\n\ndef test_both():\n    assert both(1, 1) is True\n    assert both(-1, 1) is False\n';
const small = { source: SMALL, tests: SMALL_TESTS };
/** One mutant never ends by itself, so its test process is certainly alive when it is needed. */
const HANGING = 'def countdown(n):\n    while n > 0:\n        n = n - 1\n    return n\n';
const hanging = {
  source: HANGING,
  tests: LOOPS_TESTS.replace('both, ', '').split('\n\n\ndef test_both')[0] ?? '',
  target: { perTestTimeoutMs: 6000 },
  config: { maxCallsTotal: 0 },
};
/**
 * The same hanging test process, but it ignores SIGTERM, so only SIGKILL can end it. A stopped
 * process with SIGTERM at its default action ends at once on macOS but stays stopped on Linux,
 * so escalation is only proven the same way on both when SIGTERM is ignored.
 */
const stubborn = {
  ...hanging,
  tests: `import signal\n\nsignal.signal(signal.SIGTERM, signal.SIG_IGN)\n${hanging.tests}`,
};

type Fixture = Awaited<ReturnType<typeof campaignFixture>>;
const directoryOf = ({ fixture }: Fixture): string =>
  join(fixture.dataDir, 'campaigns', fixture.config.id);
const eventsOf = (made: Fixture): CampaignEvent[] => readEvents(directoryOf(made));
const kinds = (events: readonly CampaignEvent[], kind: string): CampaignEvent[] =>
  events.filter((event) => event.kind === kind);

function launch(t: TestContext, made: Fixture, action: string) {
  const child = spawn(
    process.execPath,
    ['--import', 'tsx', resolve('tests/helpers/campaign-worker.ts'), made.path, action],
    { env: process.env, stdio: ['ignore', 'ignore', 'pipe'] },
  );
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  t.after(() => {
    child.kill('SIGKILL');
  });
  const exit = once(child, 'exit').then(([code]) => code as number | null);
  return { child, exit, error: () => stderr };
}
async function until<T>(find: () => T | undefined | false, limitMs = 30000): Promise<T> {
  const started = Date.now();
  for (;;) {
    const found = find();
    if (found !== undefined && found !== false) return found;
    if (Date.now() - started > limitMs) throw new Error('Timed out waiting for the campaign');
    await sleep(50);
  }
}
const heldPid = (made: Fixture): Promise<number> =>
  until(() => existsSync(holdMarker(made.path)) && Number(readText(holdMarker(made.path))));
const alive = (pid: number): boolean => readProcess(pid) !== undefined;
const signal = (child: ChildProcess, name: NodeJS.Signals): void => {
  assert.ok(child.pid);
  process.kill(child.pid, name);
};
/** The test process of the mutant that never ends. */
async function hangingTest(made: Fixture): Promise<number> {
  const current = (): number | undefined =>
    recordedSpawns(directoryOf(made)).find((item) => item.command.includes(' pytest '))?.pid;
  for (;;) {
    const pid = await until(current);
    await sleep(1500);
    if (current() === pid) return pid;
  }
}

/** Nothing finished twice, and the ledger, the runs and the events agree. */
function assertComplete(made: Fixture): CampaignEvent[] {
  const events = eventsOf(made);
  const distinct = (kind: string, key: string): number => {
    const values = kinds(events, kind).map((event) => event[key]);
    assert.equal(new Set(values).size, values.length, `${kind} is repeated`);
    return values.length;
  };
  assert.deepEqual(
    events.map((event) => event.sequence),
    events.map((_, index) => index + 1),
  );
  const ledger = new CampaignLedger(join(directoryOf(made), 'ledger.sqlite'));
  const batches = ledger.batches();
  const calls = ledger.calls();
  assert.ok(ledger.get('closedAt'));
  ledger.close();
  const completed = batches.filter((item) => item.status === 'completed').length;
  assert.equal(distinct('batch-end', 'batchId'), completed);
  assert.equal(distinct('model-call-started', 'callId'), calls.length);
  distinct('experiment-end', 'experimentId');
  assert.equal(kinds(events, 'campaign-closed').length, 1);
  assert.equal(existsSync(join(directoryOf(made), 'lock.json')), false);
  return events;
}

for (const hold of HOLD_POINTS)
  await test(
    `SIGKILL during ${hold}: the supervisor restarts the child and nothing repeats`,
    real,
    async (t) => {
      const made = await campaignFixture(temporaryDirectory(t), {
        ...small,
        hold,
        config: { batchSize: 7 },
      });
      const supervisor = launch(t, made, 'supervise-start');
      process.kill(await heldPid(made), 'SIGKILL');
      assert.equal(await supervisor.exit, 0, supervisor.error());
      const events = assertComplete(made);
      assert.equal(kinds(events, 'restart').length, 1);
      assert.equal(kinds(events, 'lock-acquired').length, 1);
      assert.equal(kinds(events, 'lock-takeover').length, 0);
      assert.equal(kinds(events, 'lock-inherited').length, 2);
      const { targets, interruptedExperiments, modelCalls } = summarize(events);
      assert.equal(
        targets['mini']?.experiments,
        kinds(events, 'batch-start').reduce((sum, event) => sum + Number(event['mutants']), 0),
      );
      assert.equal(interruptedExperiments, hold === 'experiment' ? 1 : 0);
      // The interrupted call stays counted, and its attempt is not repeated.
      assert.equal(modelCalls.interrupted, hold === 'generation' ? 1 : 0);
      assert.equal(modelCalls.started, 3);
      if (hold === 'generation') {
        const [lost] = kinds(events, 'model-call-interrupted');
        const same = kinds(events, 'model-call-started').filter(
          (event) =>
            event['mutantId'] === lost?.['mutantId'] && event['attempt'] === lost?.['attempt'],
        );
        assert.equal(same.length, 1);
      }
    },
  );

await test(
  'when the supervisor is killed the child stops itself, and a new supervisor takes over',
  real,
  async (t) => {
    const made = await campaignFixture(temporaryDirectory(t), hanging);
    const supervisor = launch(t, made, 'supervise-start');
    const testProcess = await hangingTest(made);
    const [started] = kinds(eventsOf(made), 'lock-inherited');
    const child = Number(started?.['pid']);
    signal(supervisor.child, 'SIGKILL');
    await until(() => !alive(child) && !alive(testProcess), 10000);
    assert.equal(
      readProcesses().some((row) => row.pgid === testProcess || row.pgid === child),
      false,
    );
    assert.equal(kinds(eventsOf(made), 'supervisor-lost').length, 1);
    const ends = kinds(eventsOf(made), 'experiment-end').length;

    const next = launch(t, made, 'supervise');
    assert.equal(await next.exit, 0, next.error());
    const events = assertComplete(made);
    assert.equal(kinds(events, 'lock-takeover').length, 1);
    assert.equal(kinds(events, 'orphan-signalled').length, 0);
    const [preserved] = kinds(events, 'interruption-preserved');
    const [interrupted] = kinds(events, 'experiment-interrupted');
    assert.equal(interrupted?.['mutantId'], preserved?.['mutantId']);
    const evidence = join(
      made.fixture.dataDir,
      'runs',
      String(preserved?.['batchId']),
      String(preserved?.['evidence']),
    );
    assert.ok(readdirSync(evidence).includes('mutant.diff'));
    assert.match(
      readText(join(evidence, 'interrupted.json')),
      /"mini\/limits\.py": "[0-9a-f]{64}"/,
    );
    const reruns = kinds(events, 'experiment-start').filter(
      (event) => event['experimentId'] === interrupted?.['experimentId'],
    );
    assert.deepEqual(
      reruns.map((event) => event['attempt']),
      [1, 2],
    );
    assert.ok(kinds(events, 'experiment-end').length > ends);
  },
);

await test(
  'only one of two supervisors runs, and a live supervisor keeps its campaign',
  real,
  async (t) => {
    const made = await campaignFixture(temporaryDirectory(t), {
      ...small,
      hold: 'between',
      config: { batchSize: 7, maxCallsTotal: 0 },
      restarts: { delayMs: 5000, perHour: 5, total: 10 },
    });
    const both = [launch(t, made, 'supervise-start'), launch(t, made, 'supervise-start')];
    const child = await heldPid(made);
    const first = await Promise.race(
      both.map((item, index) => item.exit.then((code) => [index, code])),
    );
    assert.equal(first[1], 3);
    const winner = both[first[0] === 0 ? 1 : 0];
    assert.ok(winner);
    const refused = async (): Promise<void> => {
      const others = [launch(t, made, 'resume'), launch(t, made, 'supervise')];
      assert.deepEqual(await Promise.all(others.map((item) => item.exit)), [3, 3]);
    };
    await refused();
    process.kill(child, 'SIGKILL');
    await until(() => !alive(child));
    await refused();
    assert.equal(kinds(eventsOf(made), 'restart').length, 0);
    assert.equal(await winner.exit, 0, winner.error());
    const events = assertComplete(made);
    assert.equal(kinds(events, 'lock-refused').length, 5);
    assert.equal(kinds(events, 'restart').length, 1);
  },
);

await test(
  'an owned orphan that ignores SIGTERM is killed only after verification, and one of two recoveries wins',
  exact,
  async (t) => {
    const made = await campaignFixture(temporaryDirectory(t), {
      ...stubborn,
      waits: { selfExitMs: 1000, generationExitMs: 1000, graceMs: 1000 },
    });
    const manual = launch(t, made, 'start');
    const orphan = await hangingTest(made);
    t.after(() => {
      if (alive(orphan)) process.kill(orphan, 'SIGKILL');
    });
    // A stopped process cannot notice that its parent is gone.
    process.kill(orphan, 'SIGSTOP');
    signal(manual.child, 'SIGKILL');
    await manual.exit;
    assert.equal(alive(orphan), true);
    const both = [launch(t, made, 'resume'), launch(t, made, 'resume')];
    const codes = await Promise.all(both.map((item) => item.exit));
    assert.deepEqual(codes.sort(), [0, 3], both.map((item) => item.error()).join('\n'));
    const events = assertComplete(made);
    assert.deepEqual(
      kinds(events, 'orphan-signalled').map((event) => [event['pid'], event['signal']]),
      [
        [orphan, 'SIGTERM'],
        [orphan, 'SIGKILL'],
      ],
    );
    assert.equal(kinds(events, 'lock-takeover').length, 1);
    assert.equal(alive(orphan), false);
  },
);

/** A real detached process that the table shows as a NightProof target driver it owns. */
async function ownedStandIn(t: TestContext, script: string) {
  const child = spawn(process.execPath, ['-e', script], {
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  t.after(() => {
    if (child.pid !== undefined && alive(child.pid)) process.kill(child.pid, 'SIGKILL');
  });
  await once(child.stdout, 'data');
  const pid = child.pid ?? 0;
  const command = `/usr/bin/python3 ${TARGET_DRIVER} pytest --confined`;
  const row = await until(() => readProcess(pid));
  const table = () =>
    readProcesses().map((item) => (item.pid === pid ? { ...item, command } : item));
  const signalled: [number, string][] = [];
  const options = {
    profilePrefixes: [],
    owned: [{ pid, startedAt: row.startedAt, command, role: 'helper' as const, afterExec: null }],
    table,
    log: (kind: string, fields: Record<string, unknown>) => {
      if (kind === 'orphan-signalled')
        signalled.push([Number(fields['pid']), String(fields['signal'])]);
    },
    selfExitMs: 0,
    generationExitMs: 0,
    graceMs: 2000,
  };
  return { pid, options, signalled };
}

await test('a verified orphan that honours SIGTERM is never sent SIGKILL', real, async (t) => {
  const { pid, options, signalled } = await ownedStandIn(
    t,
    "process.stdout.write('ready'); setInterval(() => {}, 1000);",
  );
  await endOwnedOrphans(options);
  assert.deepEqual(signalled, [[pid, 'SIGTERM']]);
  await until(() => !alive(pid), 5000);
});

await test('a verified orphan that ignores SIGTERM is escalated to SIGKILL', real, async (t) => {
  const { pid, options, signalled } = await ownedStandIn(
    t,
    "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setInterval(() => {}, 1000);",
  );
  await endOwnedOrphans(options);
  assert.deepEqual(signalled, [
    [pid, 'SIGTERM'],
    [pid, 'SIGKILL'],
  ]);
  await until(() => !alive(pid), 5000);
});

await test(
  'a frozen child of a dead supervisor is ended as owned before the takeover',
  exact,
  async (t) => {
    const made = await campaignFixture(temporaryDirectory(t), {
      ...small,
      hold: 'between',
      config: { batchSize: 7, maxCallsTotal: 0 },
      waits: { selfExitMs: 1000, generationExitMs: 1000, graceMs: 1000 },
    });
    const supervisor = launch(t, made, 'supervise-start');
    const child = await heldPid(made);
    t.after(() => {
      if (alive(child)) process.kill(child, 'SIGKILL');
    });
    process.kill(child, 'SIGSTOP');
    signal(supervisor.child, 'SIGKILL');
    const next = launch(t, made, 'supervise');
    assert.equal(await next.exit, 0, next.error());
    const signalled = kinds(assertComplete(made), 'orphan-signalled');
    assert.ok(signalled.length > 0);
    assert.ok(signalled.every((event) => event['pid'] === child));
  },
);

await test('nothing is signalled when ownership is in doubt', real, async (t) => {
  const start = async (command: string, args: string[]): Promise<number> => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    const pid = child.pid ?? 0;
    t.after(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    });
    await sleep(300);
    return pid;
  };
  const own = ownIdentity();
  const dead = { pid: 999999, startedAt: own.startedAt, command: 'gone', hostname: hostname() };
  const attempt = (
    child: { pid: number; startedAt: string; command: string } | null,
    supervisor = dead,
    table?: LockOptions['table'],
  ) => {
    const directory = temporaryDirectory(t);
    writeJson(join(directory, 'lock.json'), {
      campaignId: 'demo-001',
      token: 'old',
      ownerKind: 'supervisor',
      acquiredAt: new Date().toISOString(),
      supervisor,
      child: child && { ...child, role: 'campaign', afterExec: null, processGroup: child.pid },
    });
    const logged: string[] = [];
    const lock = acquireLock({
      directory,
      campaignId: 'demo-001',
      ownerKind: 'manual',
      log: (kind) => logged.push(kind),
      waits: { selfExitMs: 200, generationExitMs: 200, graceMs: 200 },
      ...(table ? { table } : {}),
    });
    return Promise.resolve({ lock, logged, directory });
  };
  const refused = async (made: Awaited<ReturnType<typeof attempt>>): Promise<void> => {
    await assert.rejects(made.lock, UncertainOrphanError);
    assert.deepEqual(made.logged, ['uncertain-orphan']);
    assert.equal(existsSync(join(made.directory, 'lock.json')), true);
    assert.equal(existsSync(join(made.directory, 'lock.takeover')), false);
  };

  const unrelated = await start('/bin/sleep', ['60']);
  const row = readProcess(unrelated);
  assert.ok(row);
  const reused = { pid: unrelated, startedAt: 'Thu Jan 1 00:00:00 1970', command: row.command };
  await refused(await attempt(reused));
  // Even with the right start time, it is not the recorded command.
  await refused(await attempt({ ...reused, startedAt: row.startedAt, command: 'node campaign' }));
  assert.equal(alive(unrelated), true);

  // The leader has exited, but a member of its group remains.
  const leader = await start('/bin/sh', ['-c', '/bin/sleep 60 & exit 0']);
  const member = readProcesses().find((item) => item.pgid === leader);
  assert.ok(member);
  await refused(await attempt({ pid: leader, startedAt: row.startedAt, command: 'sh' }));
  assert.equal(alive(member.pid), true);

  const unreadable = (): never => {
    throw new Error('ps failed');
  };
  await refused(await attempt(null, dead, unreadable));
  await refused(await attempt(null, { ...dead, hostname: 'another-computer' }));

  // The supervisor's pid now belongs to this live test process, which started at another time.
  const recycled = { ...dead, pid: own.pid, startedAt: 'Thu Jan 1 00:00:00 1970' };
  await refused(await attempt(reused, recycled));
  const taken = await attempt(null, recycled);
  await taken.lock;
  assert.deepEqual(taken.logged, ['lock-takeover']);
});

await test('restarts are limited, and an integrity refusal is never restarted', real, async (t) => {
  const run = async (code: number) => {
    const made = await campaignFixture(temporaryDirectory(t), small);
    const runtime = fixtureRuntime(made.path);
    const exit = await supervise(
      {
        ...runtime,
        childCommand: [process.execPath, '-e', `process.exit(${String(code)})`],
        restarts: { delayMs: 1, perHour: 2, total: 10 },
      },
      { start: true, excludeFrom: [] },
    );
    return { exit, made, events: eventsOf(made) };
  };
  const crashing = await run(1);
  assert.equal(crashing.exit, 1);
  assert.equal(kinds(crashing.events, 'restart').length, 2);
  assert.match(String(kinds(crashing.events, 'supervisor-stopped')[0]?.['reason']), /2 .* hour/);
  const directory = directoryOf(crashing.made);
  assert.match(restartRefusal(directory, { perHour: 5, total: 2 }) ?? '', /in total/);
  assert.equal(restartRefusal(directory, { perHour: 2, total: 9 }, Date.now() + 7200000), null);
  const refused = await run(3);
  assert.equal(refused.exit, 3);
  assert.equal(kinds(refused.events, 'restart').length, 0);
});

await test(
  'a crash while closing is restarted from the checkpoint; a batch crash is only recorded',
  real,
  async (t) => {
    const closing = await campaignFixture(temporaryDirectory(t), {
      ...small,
      hold: 'close',
      crash: true,
      config: { batchSize: 100, maxCallsTotal: 0 },
    });
    const first = launch(t, closing, 'supervise-start');
    assert.equal(await first.exit, 0, first.error());
    const restarted = assertComplete(closing);
    assert.equal(kinds(restarted, 'campaign-failure').length, 1);
    assert.equal(kinds(restarted, 'restart').length, 1);

    const failing = await campaignFixture(temporaryDirectory(t), {
      ...small,
      hold: 'experiment',
      crash: true,
      config: { batchSize: 7, maxCallsTotal: 0 },
    });
    const second = launch(t, failing, 'supervise-start');
    assert.equal(await second.exit, 0, second.error());
    const events = eventsOf(failing);
    assert.equal(kinds(events, 'restart').length, 0);
    const { batches } = summarize(events);
    assert.equal(batches.failed, 1);
    assert.ok(batches.completed >= 1);
    assert.match(String(kinds(events, 'batch-end')[0]?.['reason']), /Scripted crash/);
  },
);

await test('the deadline survives a restart, and a watcher changes nothing', real, async (t) => {
  const made = await campaignFixture(temporaryDirectory(t), {
    ...small,
    hold: 'between',
    config: { batchSize: 3, maxCallsTotal: 0, windowMinutes: 0.15 },
    restarts: { delayMs: 9000, perHour: 5, total: 10 },
  });
  const supervisor = launch(t, made, 'supervise-start');
  const child = await heldPid(made);
  const log = join(directoryOf(made), 'campaign-events.jsonl');
  const watcher = spawn('/usr/bin/tail', ['-n', '20', '-F', log], { stdio: 'ignore' });
  const [window] = kinds(eventsOf(made), 'window-start');
  await sleep(300);
  watcher.kill('SIGKILL');
  process.kill(child, 'SIGKILL');
  assert.equal(await supervisor.exit, 0, supervisor.error());
  const events = assertComplete(made);
  assert.equal(kinds(events, 'window-start').length, 1);
  const { batches } = summarize(events);
  assert.deepEqual(batches, { started: 1, completed: 1, failed: 0 });
  const [end] = kinds(events, 'window-end');
  assert.equal(end?.['windowEndsAt'], window?.['windowEndsAt']);
  assert.ok(Date.parse(end?.timestamp ?? '') > Date.parse(String(window?.['windowEndsAt'])));
});
