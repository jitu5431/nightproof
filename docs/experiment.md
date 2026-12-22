# Step 2 — real sample mutation experiment

This is a bounded, end-to-end experiment on the labelled eligibility sample,
not a general repository runner or a six-hour autonomous session.

## Commands

Run from the NightProof project root after the setup in the README:

```bash
npm run experiment -- run sample-step2-001
npm run experiment -- resume sample-step2-001
npm run experiment -- inspect sample-step2-001
npm run experiment -- patch sample-step2-001
```

A completed ID is replayed without another inference or test execution, as long as the
driver, inputs and environment are unchanged. The Step 3C security fix changed the Python
driver, so `resume sample-step2-001` now refuses with an identity error. Its evidence is
intact, and `inspect` and `patch` still work. A new ID intentionally starts a new experiment. `NIGHTPROOF_DATA_DIR` selects another evidence
root. Optional `--pause-after=planner` or `--pause-after=writer` pauses at a durable
Omega boundary. After `npm run build`, the same commands are available through
`npm run experiment:built -- <command> <id>`.

No source or test is automatically changed in `samples/eligibility`. Review the
patch output; applying, committing or publishing it is a separate human decision.
The patch is relative to a copy of the sample, not the NightProof project root.

## Actual recorded run

- Run: `sample-step2-001`
- Stable experiment: `exp-5c2bfc173fb3615fa24b00bb`
- Created: `2026-12-21T20:34:12.213Z`
- Verified: `2026-12-21T20:43:29.357Z`
- Evidence: `.nightproof/runs/sample-step2-001/`
- Mutation: `eligibility.py`, line 9, one `>=` token changed to `>`.
- Original SHA-256: `eba6ceedfaca01ed576cdc280f5cc8774f62fac5079e669553c5f0a9eb153cb7`
- Mutated SHA-256: `8c66a777e03002386a4280c767b34e644ad21e535e17036dd456583d3e22c782`

| Execution                       | Selected tests                     | Result                      | Exit |
| ------------------------------- | ---------------------------------- | --------------------------- | ---- |
| Original baseline               | Existing ages 15 and 20            | 2 passed                    | 0    |
| Mutated baseline                | Same existing tests                | 2 passed: mutation survived | 0    |
| Generated test, original, run 1 | Age-18 test                        | 1 passed                    | 0    |
| Generated test, original, run 2 | Same test, fresh process/copy      | 1 passed                    | 0    |
| Generated test, original, run 3 | Same test, fresh process/copy      | 1 passed                    | 0    |
| Generated test, mutant          | Age-18 test                        | AssertionError at line 5    | 1    |
| Complete original suite         | Existing tests plus generated test | 3 passed                    | 0    |

The actual Tirion response, retained in `candidate.py`, was:

```python
from eligibility import is_eligible


def test_age_18_is_eligible():
    assert is_eligible(18) is True
```

This code was returned by Tirion, not substituted by NightProof. The successful
CLI receipt reports **one model step, one provider request, zero tool calls,
4,592 input tokens and 30 output tokens**. Generation took about 4.988 seconds.
Reported reference cost was 47,420 USD-micros and was marked subscription-covered;
this is provider usage metadata, not a claim that new paid infrastructure was created.
Raw numeric usage is retained in `generated.json` and the sanitized CLI receipt.

### Storage refusal and recovery

The first CLI bootstrap was refused by the outer execution sandbox while opening
Tirion's storage-admission lock. The result explicitly reported **zero model steps**.
That failure was preserved; it was never called an AI response or a passing result.
After an approved execution with the necessary runtime-storage access, this command
resumed the same run:

```bash
npm run experiment -- resume sample-step2-001 --retry-preflight
```

This flag allows **one** recovery only when the saved result proves the exact
pre-dispatch storage-lock failure and zero model steps. It archives both the failed
command and its start marker. It does not retry authentication/quota failures,
timeouts, partial results or unknown model outcomes. The already successful baseline
receipts were reused. The elapsed wall time above includes the interruption and
permission recovery; individual command durations are recorded separately.

## Evidence layout and interpretation

```text
.nightproof/
├── state.sqlite                    # Existing runs/experiments/checkpoints/events
└── runs/<run-id>/
    ├── lock.sqlite                 # Per-run ownership, released by OS on crash
    ├── manifest.json               # Stable IDs, inputs/tool identities, hashes, mutation
    ├── original.py / mutated.py / existing-tests.py
    ├── mutation.diff
    ├── planning.json               # Survived vs already-detected
    ├── generation.prompt.txt
    ├── generation.started.json
    ├── generation.command.json     # Command, UTC times, duration, sanitized streams, exit
    ├── generation.preflight-*.json # Only present after the explicit storage recovery
    ├── generated.json / candidate.py
    ├── cases/*.json                # Seven command receipts and structured pytest reports
    ├── omega-journal.jsonl         # Actual Omega durable tool records
    ├── verification.json
    ├── test-only.patch             # Only emitted after all acceptance checks
    └── failure.json                # Historical last failure, if any; never erased to fake success
```

`inspect` exposes `lastRecordedFailure` separately from the current run status.
Reports include selected node IDs and setup/call/teardown outcomes. The verifier
requires a single call-phase `AssertionError` at the generated file's validated
assertion line. Syntax/import/collection/setup/teardown errors, skips, timeouts,
output overflow and source changes are not kills. The AST whitelist also proves
that the assertion calls the original `is_eligible` function with integer 18 and
expects true, rather than failing for an unrelated reason.

## Recovery and safety contract

Each case runs in a fresh disposable copy, with no inherited credentials, no user
HOME, plugin autoload disabled, explicit test selection and no parent pytest config.
Files are hashed before acceptance; unexpected writes invalidate the result. The
planner uses AST plus token positions and checks the exact expected mutated AST.
Generation can only supply one new test file through a restrictive AST grammar;
it has no edit tools. Patch viewing/replay checks artifact hashes and patch content.

For pinned targets with `doctestModules`, doctests are collected only from the
declared modules in the selection, as upstream doctest loaders do (for example
more-itertools' `load_tests` adds `DocTestSuite` for its two library modules only).
Pytest's `--doctest-modules` would otherwise also run prose docstrings in test
helper classes. Those items are deselected, never silently: each case report
lists their node IDs under `doctestsOutsideScope`. The driver refuses a doctest
run without an explicit scope of selected module files.

Successful case receipts are reused only when source, tests, candidate, driver,
dependency lock, Python identity, timeout and environment contract match. Omega
checkpoints and its tool journal handle stage progress; a start marker prevents
blindly repeating an inference whose outcome is uncertain. Do not delete markers,
change checkpoints or bypass graph validation to force a retry.

This deliberately supports only the bundled Python sample and a narrow boundary-test
grammar. The copied existing tests are trusted; the environment allowlist is **not
an OS sandbox**. General untrusted repositories, richer generated tests, distributed
workers, durable model-request reconciliation and unattended runs remain out of scope.
Local evidence is ignored by Git and is not shipped in a fresh checkout; the run
facts above document the observed local execution, not prepopulated fixture logs.
