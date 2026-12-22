# Unattended campaigns

A campaign runs many batches of never-tested mutants under one absolute deadline. Each batch is an
ordinary pinned-target run. The campaign around them is its own Omega workflow with four roles:
`snapshot-check` (or `gate-check`), `prioritiser`, `batch-runner` and `close`.

Launching either campaign needs separate approval.

## Commands

The rehearsal and the qualifying campaign use the same commit and the same worktree. Plug the
computer in, keep the lid open, and run from any directory:

```bash
# Rehearsal, 20 minutes
~/Developer/nightproof/scripts/night-launch.sh --campaign rehearsal-001 --commit "$(git -C ~/Developer/nightproof ls-remote origin refs/heads/main | cut -f1)" --worktree ~/Developer/nightproof-night --exclude-from ~/Developer/nightproof/.nightproof

# Qualifying campaign, 7 hours 15 minutes
~/Developer/nightproof/scripts/night-launch.sh --campaign night-001 --commit "$(git -C ~/Developer/nightproof ls-remote origin refs/heads/main | cut -f1)" --worktree ~/Developer/nightproof-night --exclude-from ~/Developer/nightproof/.nightproof
```

Do not push between the two: the second command would then name another commit, and the script
refuses a worktree that is at a different one. Add `--dry-run` to check the arguments only.

The script checks that the commit is `origin/main`, creates or reuses the worktree, installs the
locked dependencies and NightProof's Python environment, sets up the targets, copies the frozen
SonarQube snapshot, and hands over to `campaign supervise <id> --start`. It never prompts, and it
can be repeated until the campaign has started.

To watch, use a **second** Terminal window. This only reads; closing it has no effect:

```bash
tail -n 20 -F ~/Developer/nightproof-night/.nightproof/campaigns/night-001/campaign-events.jsonl
```

Never type into the supervisor's Terminal during the qualifying run. A long gap between events can
be one experiment running up to its 300 s limit. It is not a hang.

`campaign preflight <id>` runs every check and prints all capacity arithmetic without starting
anything. Every failed check is a refusal, for both campaigns.

## Thresholds

| Set          | Used by                      | Productive execution alone | Conservative total |
| ------------ | ---------------------------- | -------------------------- | ------------------ |
| `rehearsal`  | IDs `rehearsal-*`, `demo-*`  | at least 20 minutes        | no requirement     |
| `qualifying` | every other ID (`night-001`) | at least 7.25 h            | at least 8.75 h    |

Productive hours use only killed, survived and uncertain results: eligible mutants × the lower 95%
Wilson bound of the valid-result rate × the median duration of valid results. Test timeouts, case
timeouts and other invalid results are printed separately with their own measured durations, and
are never counted. Generation and remeasurement are each counted once. Planned model calls are the
lower of the ceiling and the number that was measured without a refusal.

## Order

boltons and dateutil batches alternate, boltons first; after every four of them (two in the
rehearsal) comes one more-itertools batch; once both are finished, more-itertools runs alone. The
order never adapts during a run.

boltons mutants follow a frozen SonarQube snapshot whose analysed revision equals the pinned commit.
Mutants in functions with unresolved findings come first, by severity (5 for a blocker down to 1 for
info); then the others by their file's cognitive complexity per line. `sonar-decisions.json` in the
campaign's directory records what moved and which findings moved it. The other targets have no
SonarQube data and keep their enumeration order. SonarQube never influences a verdict.

Without a snapshot a campaign can use `gate-fallback`: SonarQube gate-fallback: weaker than
target-level prioritisation; SonarQube did not order mutants.

## Exclusions

At the first start, every mutant in any run of the same data directory and of each `--exclude-from`
directory is excluded, so the qualifying campaign never repeats a rehearsal mutant. The sources are
recorded with their hashes. A campaign refuses to continue if one of them has changed.

Two boltons mutants from the unstored Step 4 trial run cannot be excluded by ID and may repeat.
Their combined measured cost was under 10 s.

## Deadline

The start and end of the window are recorded once and never move, whatever restarts happen. After the
end no batch starts, but one that is already running finishes. The actual end is recorded too.

## Lock, takeover and orphans

Only one process may own a campaign. Its lock holds the identity of the supervisor (pid, start time,
command line, computer) and, separately, of its child (pid, start time, command line, process group).

- While the supervisor lives, everything else is refused, even if its child is dead. Only that
  supervisor restarts the child: after 60 s, at most 5 times an hour and 10 times in all, and never
  after an integrity refusal.
- If the supervisor dies, the child notices within a second, ends what it started and exits. The
  interrupted experiment stays unfinished and runs again later.
- A takeover first proves that the old supervisor is gone, then that nothing it started still runs.
  Two simultaneous attempts cannot both succeed.
- A leftover process is signalled only if its group leader still has the recorded pid, start time and
  command line, and it is NightProof's own target driver. In any doubt nothing is signalled, the
  takeover is refused and `uncertain-orphan` is logged. Look at the named process yourself, end it
  if it is yours, and run the command again.

Before a leftover copy is deleted, its mutant diff, partial reports and file hashes are kept in
`runs/<batch>/experiments/<mutant>/interrupted-<n>/`.

A model call that started but has no recorded end is counted, uses up its attempt, and is never
repeated. NightProof does not claim that external calls run exactly once.

## Pull-the-plug demonstration

Close the supervisor's Terminal, then run the same campaign without `--start`:

```bash
cd ~/Developer/nightproof-night && NIGHTPROOF_DATA_DIR="$PWD/.nightproof" npm run target -- campaign supervise <id>
```

Record this **after** the qualifying run, with a separate `demo-*` campaign in a separate data
directory. Never run it at the same time as the qualifying run.

## Evidence

Everything is under `campaigns/<id>/` in the data directory. `campaign-events.jsonl` is append-only,
sanitised and complete from its first line; `campaign-summary.json` is computed from it alone.
Model calls appear as metadata only, never with their prompt or reply.
