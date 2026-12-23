# Campaign evidence

The published record of four NightProof campaigns, each with separate mutants. Only `night-001` is a
qualifying run.

| Folder | What it is | Commit |
| --- | --- | --- |
| [night-001](night-001/) | The qualifying campaign, 7 h 16 m 29 s on 23 December 2026 (IST) | `6961768c342351544ca328e6feaff84ef98b6cad` |
| [rehearsal-001](rehearsal-001/) | The 20-minute rehearsal before it | `6961768c342351544ca328e6feaff84ef98b6cad` |
| [demo-plug-001](demo-plug-001/) | A normal, uninterrupted demonstration. Not a qualifying run | `04e1128b944a30f5da71e66ddbe8a5ba7b6dc5a0` |
| [demo-plug-002](demo-plug-002/) | A demonstration of checkpoint recovery after a manual relaunch. Not a qualifying run | `75de21e0d47a4463d59b6df17f9789977fc9fa10` |

The log to read first is [night-001/campaign-events.jsonl](night-001/campaign-events.jsonl): one JSON
object per line, numbered, from the first process start to the last exit.

## The two demonstrations

- **demo-plug-001: normal execution.** [Events 1 to 39](demo-plug-001/campaign-events.jsonl#L1-L39) are a
  first launch that preflight refused, because the Mac was on battery power. The campaign itself begins
  at event 40. Both `preflight/` folders are kept. Its window was configured as 15 minutes and it took
  18 minutes 37 seconds, including the last batch, which had started before the deadline.
- **demo-plug-002: successful checkpoint recovery after manual relaunch.**
  [Events 115 to 125](demo-plug-002/campaign-events.jsonl#L115-L125) show the lost supervisor, the lock
  takeover and the rerun. The resumed start runs no preflight of its own, so there is one `preflight/`
  folder.

A **remeasurement** is a planned run of a survivor against newly accepted tests. It has its own
experiment ID and the stage `remeasure`. A **duplicate** would be the same experiment ID and stage
completing twice. There are none: the interrupted experiment started twice and completed once.

## Files in each campaign folder

| Path | Content |
| --- | --- |
| `campaign-events.jsonl` | The append-only event log. No prompts or replies |
| `campaign-summary.json` | Totals that NightProof computed from that log when it closed |
| `campaign.json` | The commit, configuration, window and deadline, fixed at the start |
| `queue.json`, `exclusions.json` | The frozen batches, and every mutant that was excluded beforehand |
| `priorities.json`, `sonar-decisions.json` | How SonarQube findings ordered the boltons mutants |
| `omega-journal.jsonl` | The Omega tool journal of the campaign workflow |
| `preflight/` | The sandbox proofs made just before the start |
| `sonar/` | The raw SonarQube snapshot of boltons, with its hashes |
| `batches/<batch>/manifest.json`, `summary.json`, `baseline.json` | The plan, results and clean test run of each batch |
| `batches/<batch>/experiments/<mutant>/attempt-<n>/` | One model call: its prompt, receipt, candidate test and verdict. An accepted test also has all six test runs in `cases/` |
| `batches/<batch>/experiments/<mutant>/interrupted-<n>/` | What was kept of an interrupted experiment before it ran again. The results of the rerun are beside it |
| `batches/<batch>/patches/` | The accepted tests as patches |
| `batches/<batch>/remeasure/` | Survivors run again with the accepted tests |
| `sandbox/representative-profile.sb` | One of the generated macOS sandbox profiles |
| `licences/`, `NOTICE.md` | Licences of the projects from which this material derives |
| `MANIFEST.json` | Original and exported SHA-256 of every file, and the hashes of the stored files that are not published |
| `SANITISATION.md` | What was replaced, by rule and by file |
| `REVERSIBILITY.json` | When the cleaning was last undone and compared with the originals, and by which commit |

The `<campaign>.facts.json` files hold the figures that the documentation states. They were written from a separate audit, not by the checker. They also list what the checker cannot
confirm, because its source is not published.

## How the files were cleaned

The originals were only read. In the copies, the local home folder is shown as `~`, and each local
Tirion session identifier as `session-001`, `session-002` and so on. Nothing else was changed. Upstream
authors' addresses in licences and in boltons' public test data are kept.

`REVERSIBILITY.json` is a statement made on the original machine. Others cannot repeat that check,
because it needs the replaced values, which are not published.

## Check them yourself

After the [installation](../README.md#installation), without any credential or model call:

```bash
npm run target -- evidence check runs/night-001
npm run target -- evidence check runs/rehearsal-001
npm run target -- evidence check runs/demo-plug-001
npm run target -- evidence check runs/demo-plug-002
npm run target -- evidence scan runs
```

`check` verifies every hash and compares the event log with the batches. It recomputes every figure
from the files and proves each accepted test again from its six stored runs. It fails on any
difference. The same checks are part of `npm test`.
