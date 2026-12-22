# NightProof

Foundation for an autonomous, evidence-driven mutation-testing and test-suite
improvement platform for the WeMakeDevs Night Shift Hackathon 2026
(Sonar and Future AGI). Tirion is the primary development agent.

**Milestone 4: real third-party targets.** NightProof found a genuine test gap in a pinned
copy of the open-source library boltons, and Tirion wrote a test that closes it; see
[the recorded results](docs/target-boltons.md).

**Milestone 2: one complete sample experiment.** Real Omega orchestration selects
one controlled mutation, Tirion generates the missing regression test, and independent
Pytest runs prove the test kills the mutant. This is not yet a general-purpose
unattended platform. No six-hour run or frontend has been started.

## What works

- Strict TypeScript, typed domain schemas, validated configuration and redacting JSON logs.
- Local SQLite runs, experiments, execution events and transactional checkpoints.
- A real **Future AGI Omega 1.9.0** planner → Tirion writer → independent verifier workflow,
  with durable checkpoints, a tool journal, one worker and resumable execution evidence.
- Exactly one AST/token-validated `>=` → `>` mutation in disposable copies; the sample
  source and its initial tests are never edited.
- A restricted real Tirion call, three original-test stability runs, an assertion-specific
  mutant kill, complete-suite verification and a reviewable new-test-only patch.
- The original **offline fixture** demonstration remains available separately as `npm run demo`.
- A Python 3.12 eligibility sample, Pytest baseline, coverage and secret-minimal
  subprocess environments.
- Unit/integration tests and a credential-free GitHub Actions foundation workflow.

## Quick start

Use Node **22.18 or later** (verified locally on 22.20.0), npm, Git, and
**python3.12**. macOS Apple Silicon and Linux are the intended hosts.

```bash
npm ci --ignore-scripts
python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements-dev.txt
npm run verify:env
npm run check
```

No API key is required for the automated tests or offline demo. The live experiment
requires an already configured and authenticated Tirion installation. Do not use the
system-default `python` to create the venv.

## Complete sample experiment

```bash
npm run experiment -- run sample-step2-001
npm run experiment -- resume sample-step2-001
npm run experiment -- inspect sample-step2-001
npm run experiment -- patch sample-step2-001
```

The recorded `sample-step2-001` run is verified: existing tests passed on original
and mutant, the real Tirion-generated age-18 test passed three times on original,
failed at its assertion on mutant, and the complete original suite passed. Reusing
a completed run ID reads the evidence without another model call. `resume` refuses a run
whose driver, source or environment has since changed, which now includes this recorded
run; `inspect` and `patch` still read it. Choose a fresh ID only when intentionally
requesting another experiment.

Evidence and the test-only patch live under `.nightproof/runs/<run-id>/`. Nothing is
automatically applied to the sample. See [the experiment guide](docs/experiment.md)
for actual results, safety restrictions, recovery and evidence layout.

## Original offline two-role demonstration

From the project root, using a fresh local data directory:

```bash
NIGHTPROOF_DATA_DIR=.nightproof/walkthrough npm run demo -- --pause-after-analysis
NIGHTPROOF_DATA_DIR=.nightproof/walkthrough npm run demo
NIGHTPROOF_DATA_DIR=.nightproof/walkthrough npm run demo
```

The first call pauses after the analyst (one scripted model call); the second
resumes the reviewer (one call); the third reuses the successful result (zero
calls). These are sequential invocations, not parallel workers. State lives in
`state.sqlite` inside the selected directory. Use a different directory to begin
a fresh demonstration; do not delete active state to recover a run.

The analyst fixture describes a documented minimum age of **18**, with existing
tests at **15** and **20**. The reviewer receives that handoff through Omega.
Neither role claims to have generated a new test or verified a mutation.
`npm run test:python` separately executes the real sample baseline.

## Commands

| Command                                   | Purpose                                                                 |
| ----------------------------------------- | ----------------------------------------------------------------------- |
| `npm run dev`                             | Watch/restart the fixture CLI; an already completed run is not repeated |
| `npm run demo`                            | Execute or resume the offline Omega fixture                             |
| `npm run build` / `npm start`             | Compile / execute the built CLI                                         |
| `npm run typecheck`                       | Strict checking of source, tests and scripts                            |
| `npm run lint`                            | Type-aware ESLint; zero warnings                                        |
| `npm run format:check` / `npm run format` | Check / apply Prettier                                                  |
| `npm test`                                | Sequential TypeScript tests in a minimal environment                    |
| `npm run test:coverage`                   | Native Node coverage, thresholds and LCOV output                        |
| `npm run test:python`                     | Pytest baseline, coverage XML and JUnit output                          |
| `npm run verify:env`                      | Versions, required tooling, official package pins and SQLite            |
| `npm run check`                           | All local quality gates and build                                       |
| `npm run target -- campaign preflight ID` | Check a campaign and its capacity without starting it                   |

## Safety and boundaries

Only the bundled sample and the pinned, reviewed targets in `targets/` are executed.
Mutation happens in disposable copies, never in a clone. Environment allowlisting and a temporary HOME protect subprocesses
from inherited credentials, but are not a sandbox by themselves. Real targets also run inside a
[macOS sandbox](docs/sandbox.md) without network access, and never start without it.
Do not point this implementation at untrusted code. A per-run SQLite lock prevents
concurrent owners of the same experiment and is released automatically on process
exit. Keep one active experiment on this small machine; distributed scheduling and
leases remain future work. Generated code must pass a narrow AST allowlist before
it can execute; this is deliberately limited to the sample boundary test.

No `.env` is loaded automatically. `.env.example` contains only non-secret
configuration names. Databases, environments, dependencies and coverage artifacts
are ignored by Git. Database files are local plaintext; never pass credentials
into workflow inputs or checkpoints. Log redaction is defense in depth, not a
permission to log secrets. Omega automatic tracing is explicitly disabled.

## Documentation

- [Complete sample experiment and actual evidence](docs/experiment.md)
- Real targets: pinned [boltons](docs/target-boltons.md), [dateutil](docs/target-dateutil.md) and
  [more-itertools](docs/target-more-itertools.md)
- [Experiment sandbox and its proof](docs/sandbox.md)
- [Unattended campaigns: launch, recovery and evidence](docs/night-run.md)
- [Architecture and future algorithms](docs/architecture.md)
- [Development and verified Omega API surface](docs/development.md)
- [Testing and evidence interpretation](docs/testing.md)
- [Reference study and attribution](docs/references.md)
- [SonarQube Cloud baseline, remediation and CI analysis](docs/sonarqube.md)

Original NightProof code is [MIT licensed](LICENSE). Dependencies and references
retain their own licences; none of the reference projects was cloned into this
submission.
