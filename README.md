# NightProof

[![Foundation CI](https://github.com/jitu5431/nightproof/actions/workflows/ci.yml/badge.svg)](https://github.com/jitu5431/nightproof/actions/workflows/ci.yml)
[![Quality gate](https://sonarcloud.io/api/project_badges/measure?project=jitu5431_nightproof&metric=alert_status)](https://sonarcloud.io/summary/overall?id=jitu5431_nightproof&branch=main)
[![Licence: MIT](https://img.shields.io/badge/licence-MIT-blue.svg)](LICENSE)

**Finds gaps in a test suite overnight, writes tests for them, and keeps only the tests it can prove.**

Built for the WeMakeDevs Night Shift Hackathon 2026.

## Overview

A test suite can be green and still miss bugs. NightProof makes one small change to a pinned copy of
an open-source library, such as `<` to `<=`, and runs the library's own tests. If they still pass, the
change _survived_: the suite has a possible gap. A Tirion writer is then asked for a test, and a
separate verifier that uses no model decides from repeated test runs whether that test really closes
the gap.

One night, on [boltons](docs/target-boltons.md), [dateutil](docs/target-dateutil.md) and
[more-itertools](docs/target-more-itertools.md):

|                 |                                                                                            |
| --------------- | ------------------------------------------------------------------------------------------ |
| Campaign window | **7 h 16 m 29 s**, no restarts ([log](runs/night-001/campaign-events.jsonl))               |
| Changes tested  | **2,120** distinct mutants in 53 batches ([summary](runs/night-001/campaign-summary.json)) |
| Tests accepted  | **62** of 140 model calls ([patches and proofs](runs/night-001/batches/))                  |
| Detection rate  | **75.00% → 78.20%** of mutants with a valid result ([figures](runs/night-001.facts.json))  |

Every campaign figure on this page can be recomputed from [`runs/`](runs/README.md), except the few
that are marked as coming from elsewhere.

## Architecture

```mermaid
flowchart TB
  subgraph owner["Supervisor: one lock, bounded restarts, absolute deadline"]
    subgraph omega["Omega durable workflow"]
      S["Snapshot check"] --> P["Prioritiser<br/>frozen queue"] --> B["Batch runner"] --> C["Close"]
    end
  end
  Q["SonarQube snapshot<br/>of the target"] --> S
  B --> E["Run the existing tests<br/>on each mutant"]
  E -->|survivor| W["Tirion writer<br/>no tools, one request"]
  W --> V["Independent verifier<br/>no model"]
  V -->|accepted| R["Patch, and survivors<br/>run again"]
  E -.-> X["macOS sandbox-exec<br/>no network, one writable folder"]
  V -.-> X
  B --> L[("Event log, ledger<br/>and checkpoints")]
```

- **Omega durable workflow.** A campaign is an Omega workflow whose batches are Omega workflows of
  their own. SQLite checkpoints and Omega's tool journal let it continue after a crash.
- **Writer, then independent verifier.** Tirion only proposes a test. It is accepted if it passes three
  times on the original code, fails twice at one of its own assertions on the mutant, and the complete
  original suite still passes with it.
- **Sandbox boundary.** Every process that runs target code starts through
  [`sandbox-exec`](docs/sandbox.md). If the profile cannot load, nothing runs.
- **Supervisor, lock and recovery.** One process owns a campaign. A leftover process is ended only when
  it is proven to be NightProof's own; [the rules](docs/night-run.md#lock-takeover-and-orphans) refuse
  in any doubt.
- **SonarQube-ordered frozen queue.** Findings decide which boltons mutants run first. The queue is
  fixed and hashed before the first experiment.

More in [the architecture guide](docs/architecture.md).

## Installation

Node **22.18 or later**, npm, Git and **python3.12**. Campaigns need macOS, because of its sandbox. The
tests and the evidence checks also run on Linux.

```bash
npm ci --ignore-scripts
python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements-dev.txt
npm run verify:env
npm run check
```

None of this needs a credential. A new campaign also needs a signed-in Tirion installation.

## Reproducing the results

Check the published evidence, without a credential or a model call:

```bash
npm run target -- evidence check runs/night-001
npm run target -- evidence check runs/rehearsal-001
npm run target -- evidence scan runs
```

`check` verifies every hash, compares the event log with the batches, recomputes the figures below and
proves all 62 accepted tests again from their stored runs. It does not run the tests again.

The evidence was copied out of the campaign's data directory with:

```bash
npm run target -- evidence export night-001 --from <data-directory> --to runs/night-001
```

Two exports of the same data are byte-identical. The copies are cleaned of two kinds of local values.
On the original machine that cleaning was undone and
[every file matched its original hash](runs/night-001/REVERSIBILITY.json). Others cannot repeat that
one step, because the replaced values are not published. See
[how it was cleaned](runs/night-001/SANITISATION.md).

A new campaign tests other mutants and calls a model, so it will not give identical figures.
[The operating guide](docs/night-run.md) explains how to run one.

## Omega integration

NightProof uses Future AGI's Omega 1.9.0 (`@future-agi/omega-core`, `-sdk` and `-memory`) as its agent
runtime:

- The workflow runner executes the campaign roles and, inside each batch, the planner, runner, writer,
  verifier and before/after stages.
- Each finished step is checkpointed. The [Omega journal](runs/night-001/omega-journal.jsonl) records
  tool outcomes, so a resumed run does not repeat finished work.
- These are Omega tool steps. Only the writer uses a model.

## SonarQube integration

Two separate uses, never mixed:

| SonarQube project                                                                                 | Purpose                                                                                                                              |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| [`jitu5431_nightproof`](https://sonarcloud.io/summary/overall?id=jitu5431_nightproof&branch=main) | NightProof's **own** code. CI fails if its quality gate fails; the gate is the unmodified _Sonar way_ ([details](docs/sonarqube.md)) |
| [`jitu5431_boltons`](https://sonarcloud.io/summary/overall?id=jitu5431_boltons)                   | Findings in a **target**. They only order mutants and never influence a verdict                                                      |

The boltons findings come from [a frozen snapshot](runs/night-001/sonar/) whose analysed revision
equals the pinned commit. [The decision record](runs/night-001/sonar-decisions.json) shows what moved,
and because of which finding.

## Safety guarantees

- Target code has no network access and can write only to its disposable copy. The original clone is
  never edited. [Proofs from just before the start](runs/night-001/preflight/).
- The writer has every tool denied, no subagents and one request per call. All 140 records show 0 tool
  calls and 0 permission prompts ([figures](runs/night-001.facts.json)).
- Generated code must fit a narrow test grammar before it may run. Patches are never applied
  automatically.
- A model call that was interrupted stays counted and is never repeated silently.
- Logs are redacted as they are written. Databases, credentials and local paths are not committed.

Only run targets that you have reviewed. The sandbox is one layer, not a promise about hostile code.
Its limits are [documented](docs/sandbox.md#limits).

## Results

Campaign `night-001`, 23 December 2026, 03:22:07 to 10:38:36 IST, commit `6961768`. All figures:
[night-001.facts.json](runs/night-001.facts.json), recomputed from
[the event log](runs/night-001/campaign-events.jsonl).

| Experiments                  |                                       |
| ---------------------------- | ------------------------------------- |
| Distinct mutants             | 2,120 in 53 batches, 0 failed batches |
| Killed by the existing tests | 1,545                                 |
| Survived                     | 515                                   |
| Invalid or timed out         | 60                                    |

| Generated tests           |                                                                                   |
| ------------------------- | --------------------------------------------------------------------------------- |
| Model calls               | 140, on 97 survivors: 136 gave a test, 4 gave no answer                           |
| Accepted                  | 62: boltons 35, more-itertools 17, dateutil 10                                    |
| Rejected                  | 78: 46 outside the test grammar, 28 not failing at an assertion, 4 without a test |
| Additional mutants killed | 66: 62 that a test was written for, 4 as a side effect                            |
| Remeasurements            | 151, on 95 survivors. None went from killed back to survived                      |

| Detection      | Before     | After      |
| -------------- | ---------- | ---------- |
| **All**        | **75.00%** | **78.20%** |
| boltons        | 75.06%     | 79.29%     |
| dateutil       | 68.60%     | 69.84%     |
| more-itertools | 88.59%     | 93.63%     |

Detection is the number of killed mutants divided by all that were killed or survived.

An accepted test, [written for `boltons.statsutils`](runs/night-001/batches/night-001-boltons-b001/patches/m-036f1af1b2d471c94d2951dd.patch):

```python
def test_get_zscore_zero_std_dev():
    stats = Stats([5, 5, 5])
    assert stats.get_zscore(5) == 0
    assert stats.get_zscore(6) == float('inf')
    assert stats.get_zscore(4) == float('-inf')
```

[The rehearsal](runs/rehearsal-001/campaign-summary.json) before it tested 120 other mutants: 94
killed, 25 survived, 1 invalid, with 3 model calls and 1 accepted test.

## SonarQube finding

In boltons, mutants inside functions that SonarQube had flagged survived about twice as often:

| boltons                     | Flagged functions | Other functions |
| --------------------------- | ----------------- | --------------- |
| Mutants with a valid result | 82                | 792             |
| Survived the existing tests | 40 (**48.8%**)    | 178 (**22.5%**) |

All 40 survivors in flagged functions were given to the writer, and 32 of the 35 tests accepted for
boltons were for them ([figures](runs/night-001.facts.json)).

**This is an observation, not a causal result.** The flagged mutants also ran first, so they reached
the writer before the call limit did. There was no controlled comparison.

## Pull-the-plug demonstrations

Two short campaigns on 23 December 2026, after `night-001`. **Neither is a qualifying run.** Each used its
own worktree at a pushed commit and excluded every mutant of the recorded earlier runs. All results
above are from `night-001` at commit `6961768`, not from these.

|                                                              | demo-plug-001: normal execution                                                           | demo-plug-002: recovery after a manual relaunch                                           |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Evidence                                                     | [log](runs/demo-plug-001/campaign-events.jsonl), [figures](runs/demo-plug-001.facts.json) | [log](runs/demo-plug-002/campaign-events.jsonl), [figures](runs/demo-plug-002.facts.json) |
| Commit                                                       | `04e1128`                                                                                 | `75de21e`                                                                                 |
| Configured window                                            | 15 minutes                                                                                | 15 minutes                                                                                |
| Actual duration                                              | 18 m 37 s                                                                                 | 15 m 18 s                                                                                 |
| Excluded earlier mutants (boltons, dateutil, more-itertools) | 990, 940, 470                                                                             | 1,020, 970, 500                                                                           |
| Mutants tested                                               | 90 in 9 batches                                                                           | 70 in 7 batches                                                                           |
| Killed, survived, invalid                                    | 67, 20, 3                                                                                 | 55, 15, 0                                                                                 |
| Planned remeasurements                                       | 4                                                                                         | 6                                                                                         |
| Experiments that completed twice                             | 0                                                                                         | 0                                                                                         |
| Model calls, accepted tests                                  | 3, 2                                                                                      | 3, 1                                                                                      |
| Lost supervisors, lock takeovers, automatic restarts         | 0, 0, 0                                                                                   | 1, 1, 0                                                                                   |

### demo-plug-001: normal execution

- **It was meant to be the recovery demonstration, but it finished before the participant interrupted
  it.** It shows an ordinary, uninterrupted run and no recovery.
- [Preflight refused the first launch](runs/demo-plug-001/campaign-events.jsonl#L1-L39), because the Mac
  was on battery power. The participant launched it again on mains power, and all 18 checks passed.
- The window was configured as 15 minutes, and the run took 18 minutes 37 seconds. The difference is the
  final batch, which had started before the deadline and was allowed to finish. No batch started after
  the deadline.

### demo-plug-002: successful checkpoint recovery after manual relaunch

The participant closed the launch Terminal window in the middle of an experiment, which killed the
supervisor. The interruption was deliberate and real, not simulated or staged.
[Events 115 to 125](runs/demo-plug-002/campaign-events.jsonl#L115-L125) show what followed (IST):

| Event   | Time        | What happened                                                                                                                                                                                          |
| ------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 115     | 16:17:31    | An experiment on more-itertools started, attempt 1                                                                                                                                                     |
| 116     | 16:17:55    | The worker, which checks for its supervisor every second, found it gone. It logged `supervisor-lost` and stopped its test processes                                                                    |
| 117     | 16:18:26    | **The participant relaunched the campaign by hand**, 31 s later, with the resume command                                                                                                               |
| 118     | 16:18:27    | The new supervisor verified that the old owners were dead and took over the lock                                                                                                                       |
| 119–121 | 16:18:27–28 | A new worker started and inherited the lock                                                                                                                                                            |
| 122–123 | 16:18:28    | [The partial evidence](runs/demo-plug-002/batches/demo-plug-002-more-itertools-b001/experiments/m-44864455c9210e94009629fc/interrupted-1/) was preserved, and the experiment was logged as interrupted |
| 124–125 | 16:18:28–43 | Only that experiment ran again, as attempt 2, and ended: killed                                                                                                                                        |

- **This was not an automatic restart.** A supervisor restarts a worker that dies, but nothing restarts
  a dead supervisor. The log has no `restart` event.
- **Nothing that had finished ran again**, and the deadline did not move. A kill needs two test runs. The
  first had finished before the interruption and was reused; attempt 2 repeated only the interrupted
  second one.
- **Remeasurements are not repeats.** The 6 remeasurements are planned runs of survivors against a newly
  accepted test, each with its own experiment ID. No experiment completed twice.
- No model call was in progress at the interruption, so this does not show recovery of one.

Whether the two boltons mutants of the unstored early trial were among those tested is UNKNOWN here too.

## Limitations and disclosures

- **Productive time.** The window lasted 7 h 16 m 29 s, or 436.48 minutes. Of these, 314.37 were spent
  on experiments with a valid result. The rest was invalid experiments (59.7), generation (21.4),
  remeasurement (17.0), verification (7.2), and baselines and setup (about 16.8).
- **Deadline.** The campaign ended 1 m 29 s after its deadline, finishing a batch that had started 65 s
  before it. Nothing new started afterwards.
- **Call limit.** At 140 calls, 418 of the 515 survivors never reached the model.
- **Equivalent mutants.** Some survivors may not change behaviour at all, so no test could kill them.
  How many is UNKNOWN.
- **Scope.** Results cover only the mutants that ran, not the whole libraries.
- **Earlier selections.** 12 dateutil mutations had also been selected by an earlier run,
  `dateutil-benchmark-001`, under other IDs. That run failed at its baseline and executed none of them,
  so no result was repeated. In `night-001` they took 100.3 s: 7 killed, 5 survived, no model call. No
  mutant ran twice in `night-001`, and none of its 310 excluded mutants ran.
- **Possible repeats.** Two boltons mutants from an unstored early trial may have been tested again.
  This is UNKNOWN.
- **Activity on the computer.** Between 07:04 and 07:15 IST the participant closed other applications on
  the Mac because of memory pressure. They state that they did not interact with NightProof, Tirion or
  the supervisor's Terminal. The campaign log shows no command, permission response or restart. We do
  not claim that the whole computer was untouched.
- **Power.** The macOS power log shows battery power for about 32 s at the start of the window
  (03:22:04 to 03:22:36 IST), then mains power. It shows no sleep. That log is not published, because it
  also lists unrelated applications.
- **Cleaned evidence.** The published copies show the home folder as `~` and Tirion session identifiers
  as pseudonyms. [Every change is listed](runs/night-001/SANITISATION.md).

## AI-use disclosure

- **Tirion** was the main build tool and implemented the NightProof code. Inside the product it also
  wrote the generated tests, through the `claude-plan` profile with `claude-opus-5-6`.
- **Claude Code** contributed architecture, planning and review prompts, the doctest-scope fix, the
  macOS orphan-test fix (commit `6961768`) and the audits.
- **ChatGPT** was used for coordination and review.
- **Omega** is the agent runtime and durable journal.
- **Commits** are authored by the participant, jitu5431.

Ideas studied in other projects are credited in [the references](docs/references.md).

## Eligibility

[The event's rules](https://www.wemakedevs.org/hackathons/nightshift/rules), read on 23 December 2026,
say:

> 06 Your agents must run unattended for at least 6 hours during the hackathon, with a log to show it.

What the evidence supports: the agents ran without human input to the agents for 7 h 16 m 29 s; the
participant closed other applications on the Mac at 07:04–07:15 IST.
[The log](runs/night-001/campaign-events.jsonl) covers the whole period.

The rules do not define "unattended". Whether other activity on the same computer matters is
**UNKNOWN**, and is for the organisers to decide.

## Commands and documentation

| Command                                   | Purpose                                                          |
| ----------------------------------------- | ---------------------------------------------------------------- |
| `npm run check`                           | Every local quality gate                                         |
| `npm test`                                | TypeScript tests, including the checks of the published evidence |
| `npm run demo`                            | A small offline Omega demonstration with a scripted model        |
| `npm run target -- evidence check DIR`    | Recompute published figures from their files                     |
| `npm run target -- campaign preflight ID` | Check a campaign and its capacity without starting it            |

- [Running a campaign: launch, recovery and rules](docs/night-run.md)
- [Published evidence](runs/README.md)
- [Architecture](docs/architecture.md), [sandbox](docs/sandbox.md) and [testing](docs/testing.md)
- [The first sample experiment](docs/experiment.md)
- [SonarQube analysis of NightProof itself](docs/sonarqube.md)
- [Development notes and the verified Omega API](docs/development.md)

## Licence

NightProof is [MIT licensed](LICENSE). Material in `runs/` that derives from the target libraries stays
under their licences; see the [notice](runs/night-001/NOTICE.md).
