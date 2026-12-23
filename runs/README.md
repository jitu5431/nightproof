# Campaign evidence

The published record of two unattended NightProof campaigns, both at commit
`6961768c342351544ca328e6feaff84ef98b6cad`.

| Folder | What it is |
| --- | --- |
| [night-001](night-001/) | The qualifying campaign, 7 h 16 m 29 s on 23 December 2026 (IST) |
| [rehearsal-001](rehearsal-001/) | The 20-minute rehearsal before it, with separate mutants |

The log to read first is [night-001/campaign-events.jsonl](night-001/campaign-events.jsonl): one JSON
object per line, numbered, from the first process start to the last exit.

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
| `batches/<batch>/patches/` | The accepted tests as patches |
| `batches/<batch>/remeasure/` | Survivors run again with the accepted tests |
| `sandbox/representative-profile.sb` | One of the generated macOS sandbox profiles |
| `licences/`, `NOTICE.md` | Licences of the projects from which this material derives |
| `MANIFEST.json` | Original and exported SHA-256 of every file, and the hashes of the stored files that are not published |
| `SANITISATION.md` | What was replaced, by rule and by file |
| `REVERSIBILITY.json` | When the cleaning was last undone and compared with the originals, and by which commit |

`night-001.facts.json` and `rehearsal-001.facts.json` hold the figures that the documentation states.
They were written from a separate audit, not by the checker. They also list what the checker cannot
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
npm run target -- evidence scan runs
```

`check` verifies every hash and compares the event log with the batches. It recomputes every figure
from the files and proves each accepted test again from its six stored runs. It fails on any
difference. The same checks are part of `npm test`.
