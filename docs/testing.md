# Testing and evidence

## Local gates

```bash
npm run typecheck
npm run lint
npm run format:check
npm test
npm run test:coverage
npm run test:python
npm run build
npm run verify:env
```

`npm run check` runs type checking, lint, formatting, TypeScript coverage tests,
Python tests and build in that order, stopping at the first failure. No check uses
`continue-on-error`, suppresses a failed exit code, or replaces a failing test with
a fixture response. The CI workflow invokes the same gates.

## Step 2 tests

The TypeScript suite adds real Omega tool-role integration over actual Python
subprocesses, successful mutation detection, surviving/already-detected mutants,
baseline failures, invalid generated code, incorrect assertion locations/types,
collection/import/syntax errors, skips, source writes, timeouts, output limits,
content-keyed replay, generation idempotency, patch integrity, safe paths, CLI
inspection and the per-run SQLite lock. Unit generators are explicitly labelled
fixtures and cannot be selected by the production CLI.

`tests/python/test_driver.py` contains 109 deterministic tests of AST mutation,
UTF-8 byte/encoding limits, allowed test grammar, rejected code, pytest phase
reporting and configuration isolation. `npm run test:python` runs those plus the
**two unchanged sample tests**. Neither unit fixture tests nor their mock model
responses are presented as real generation evidence.

`tests/python/test_target.py`, `tests/target.test.ts` and `tests/target-cases.test.ts` cover the
pinned-target engine against a tiny local Git repository: both mutation operators, rejected
mutants, the import-path check, baselines, verdicts, licence and pin mismatches, model budgets,
and a real SIGKILL during an experiment followed by a resume. CI never clones a real target.

`tests/campaign*.test.ts` cover campaigns with the same fixture. `campaign-recovery.test.ts` starts
real supervisors and children and kills them with SIGKILL during an experiment, during generation,
between batches and while closing; it also covers competing owners, orphans, reused process IDs,
restart limits and the deadline. These tests need the system's `ps`. Where a surrounding sandbox
refuses it they are skipped, so run them in an ordinary Terminal:

```bash
node --import tsx --test --test-reporter=spec tests/campaign-recovery.test.ts
```

The actual CLI experiment in [experiment.md](experiment.md) separately records
one real Tirion inference and all seven verification executions. CI does not make
model calls or require Tirion credentials; its existing `npm run check` covers the
expanded local suites.

## Foundation tests

- **Configuration:** defaults, supported values, all log levels, timeout bounds,
  blanks/NUL, non-decimal numbers, fractions, overflow, nonmutation and safe errors.
- **Logging:** ISO timestamps, level filtering, single-line JSON, nested keys,
  arrays, literal secrets in keys/values/messages, bearer credentials, URL userinfo,
  Error suppression, cycles, BigInt, getters, hostile objects and failing sinks.
- **Persistence:** reopen durable runs/experiments, validated records, foreign keys,
  identity checks, legal status transitions, atomic checkpoint/event rollback,
  replay conflict rejection, monotonic sequences, unknown schemas and corrupt data.
- **Checkpoint recovery:** two Omega agent roles, real handoff, no repeated calls
  on successful replay, reopen/resume after pause, rejected incompatible state,
  callback failure and an actual child-process SIGKILL followed by recovery.
- **Execution environment:** only explicit environment fields reach a subprocess;
  a synthetic parent secret is absent. No private credential is read for this test.

The crash worker sends an IPC message **after** the SQLite commit, then waits.
Its parent sends SIGKILL, checks the exit signal, opens the same database and
asserts that only the unfinished review role is called. This tests a real process
crash, not merely an exception. It does not prove power-loss recovery or exactly-once
side effects inside an in-flight step.

## Coverage

`npm run test:coverage` uses Node's native V8 coverage with gates of **90% lines,
85% branches and 90% functions**, and writes `coverage/lcov.info`. The report covers
loaded `src/**/*.ts` modules, including the experiment CLI. The original foundation
CLI and developer scripts are smoke-tested separately and are not in that aggregate. V8's
TypeScript/source-map metrics are not a mutation score.

`npm run test:python` writes `coverage/python.xml` and `coverage/python-junit.xml`
using pytest-cov/coverage. It disables automatic plugin discovery and explicitly
loads only pytest-cov. The sample requires 100% statement coverage, which is easy
for this one-line function and intentionally **does not** cover the age-18 boundary.
The sample's initial suite remains two tests: age 15 rejected, age 20 accepted.
The Python driver unit tests are additional, not changes to that baseline. The
100% coverage gate measures the sample only. A second run measures the driver and the
subprocesses its tests start, writes `coverage/python-driver.xml` and requires 90%.

All reports under `coverage/` are generated local artifacts, not committed results.
CI uploads only named coverage/JUnit files, not databases, environment files or
arbitrary workspace contents.

## Honest outcome interpretation

- The sample's passing baseline is actual Pytest execution.
- Scripted Omega replies are labelled fixtures, never reported as live AI output.
- `modelCalls` counts calls to fixture providers, not paid API calls.
- Step 2 demonstrates one survivor killed by a real generated boundary test; this
  is a single controlled example, not a general mutation-score benchmark.
- A verified test-only patch exists in local evidence; it is not applied to the sample.
- SonarQube results are recorded in [sonarqube.md](sonarqube.md), separately from mutation
  results. No six-hour uptime result exists yet.
- A test subprocess timeout, signal, spawn error or nonzero exit is a failure.
- The fixture environment is not sufficient to safely execute an untrusted target.

The sample now proves original-pass, existing-suite survivor, generated-test kill,
three independent original reruns, full-suite success and a test-only patch with
linked evidence. Pinned targets add OS confinement, call budgets and escape checks; see
[sandbox.md](sandbox.md). Arbitrary repositories remain out of scope.

`tests/sandbox.test.ts` runs the escape checks under the real profile. It is skipped on Linux and
inside another sandbox, so run `npm run check` from an ordinary macOS Terminal to include it.
