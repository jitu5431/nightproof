# Architecture

## Milestone 2: an executable sample path

The architecture remains a modular monolith. `src/orchestration/experiment.ts`
uses the installed Omega `AgentWorkflowRunner` to execute three meaningful role
nodes: deterministic planner, real Tirion writer, and deterministic verifier.
These are genuine Omega **tool steps**, not three scripted model personas. Only
test writing needs inference; a model never determines pytest success or failure.

- `python/nightproof_driver.py`: AST/token-validated mutation, restrictive generated
  test grammar and a structured pytest hook plugin.
- `src/experiment/`: immutable input identities, execution receipts, independent
  verification and construction/validation of a new-test-only patch.
- `src/integrations/tirion.ts`: one bounded non-interactive CLI request; all tools
  denied, no subagents, terminal outcome/restriction checks and numeric usage capture.
- `src/execution/process.ts`: no-shell process execution, output bounds, deadlines,
  process-group termination and reused log redaction.
- `src/evidence/files.ts`: atomic fsynced evidence writes, canonical paths and a
  separate SQLite transaction lock held for the lifetime of a run invocation.
- `src/orchestration/checkpoints.ts`: shared checkpoint validation, preserving the
  original foundation workflow.

Omega's `FileOmegaDurableTaskJournalStore` records tool outcomes. Existing SQLite
checkpoints record graph progress. Each pytest case also has a content-keyed receipt,
so a resumed step does not repeat successful subprocess work. Source/test/driver/
dependency identities and timeout configuration must still match. A generation-start
marker prevents an uncertain interrupted inference from being silently repeated.
See [the experiment guide](experiment.md) for the actual verified run and limits.

## Milestone 4: pinned third-party targets

`src/orchestration/durable.ts` is the one Omega runner, shared by the sample and target
workflows. The target graph is planner, runner, a writer and a verifier per attempt, the
before/after stage, a bounded retry of survivors deferred by quota, and a final before/after stage.

- `targets/*.json`: declarative pins, licences, test selections, exclusions and limits.
- `python/nightproof_target.py`: general AST-located mutations, the generated-test grammar and
  a pytest runner that reports timeouts and where the package was imported from.
- `src/target/`: pinned checkouts, stable mutant IDs, verdicts, sampling and projections.
- `src/execution/sandbox.ts`: the [macOS sandbox](sandbox.md) around every target process.
- `src/target/quota.ts`: quota refusals, reset times and bounded backoff.
- `src/persistence/store.ts`: each experiment and its ledger event commit together, so a
  completed experiment is recorded exactly once, even across a SIGKILL.

See [the boltons target](target-boltons.md) for the verdict rules, results and limits.

## Milestone 5: unattended campaigns

A campaign is an outer Omega workflow that runs pinned-target workflows as batches. See
[the operating rules](night-run.md).

- `campaigns/*.json`: windows, ceilings, thresholds, fixed ordering and the SonarQube source.
- `src/campaign/campaign.ts`: creation, the four roles, the batch loop and the final comparison of
  events, ledger and batch results.
- `src/campaign/supervisor.ts`, `lock.ts`, `processes.ts`: one owner, bounded restarts, and orphans
  that are ended only when they are proven to be NightProof's own.
- `src/campaign/events.ts`: the append-only evidence log, from which every summary is computed.
- `src/campaign/calls.ts`: campaign-wide model ceilings; an interrupted call stays counted.
- `src/campaign/preflight.ts`, `capacity.ts`: refusals before a start, and the workload projection.
- `src/export/`: the reproducible copy of a campaign for [`runs/`](../runs/README.md), its reversible
  cleaning, a checker that recomputes the figures from the copy alone, and the secret scan.
- `src/campaign/sonar.ts`, `prioritise.ts`: a frozen SonarQube snapshot and the order it gives.
  `python/nightproof_spans.py` only parses, and is separate so that the mutation driver's hash and
  every stored mutant ID stay the same.

## Preserved foundation: a small modular monolith

One Node process owns an Omega workflow and a synchronous SQLite connection.
Agent steps execute sequentially (`maxConcurrency: 1`); tests also use one worker.
Python runs in its own 3.12 venv. No Docker daemon, database server, vector store,
web server or resident scheduler is needed on the 8 GB development machine.

```text
CLI → validated configuration → Omega AgentWorkflowRunner
                                input → analysis role → review role → result
                                              │ checkpoint events
                                              ▼
                           SQLite transaction: checkpoint + execution event

Separate trusted sample baseline → isolated environment → Python 3.12 / Pytest
```

The two roles are real Omega agents using separate, explicitly scripted providers.
They are a wiring/recovery demonstration, not live AI analysis or independent
mutation verification. The reviewer checks that Omega supplied the analyst's
output. The baseline command records actual Python results separately.

### Boundaries implemented now

| Module                            | Responsibility                                                            |
| --------------------------------- | ------------------------------------------------------------------------- |
| `src/domain/models.ts`            | All nine requested models and runtime schemas; JSON-safe persisted values |
| `src/config.ts`                   | Validated local paths, one worker, log level and bounded fixture timeout  |
| `src/logging.ts`                  | ISO-timestamped JSON; nested sensitive-key and explicit-value redaction   |
| `src/persistence/store.ts`        | Runs, experiments, checkpoints and compact checkpoint events              |
| `src/orchestration/foundation.ts` | Omega graph, agent registration, checkpoint adaptation and resume         |
| `src/execution/environment.ts`    | Minimal subprocess environment; explicitly not a sandbox                  |
| `scripts/`                        | Environment checks and bounded trusted test invocations                   |

The domain models cover Repository, Run, Experiment, Mutation, TestResult,
GeneratedTest, VerificationResult, Checkpoint and ExecutionEvent. They describe
general product contracts without creating empty classes. The original foundation
workflow remains fixture-only; the new experiment workflow permits live execution
only for the bundled, explicitly labelled sample and the pinned targets.

### Persistence and recovery contract

- SQLite's built-in Node driver avoids native addon compilation. It remains
  experimental on Node 22; the warning is not suppressed.
- Schema version 1 is installed transactionally. Unknown newer versions fail
  closed, never reset data. Runtime schemas validate records on read/write.
- WAL, `synchronous=FULL`, foreign keys, parameterized statements and a five-second
  busy timeout are enabled. Files are mode 0600; newly created parent directories
  request 0700. Storage is not encrypted.
- Each checkpoint and its event commit in one `BEGIN IMMEDIATE` transaction.
  A conflicting event rolls the checkpoint back. Exact checkpoint replay is
  idempotent; changed content under the same identity is rejected.
- Checkpoint ordering uses an increasing per-run sequence, not wall-clock order.
- The awaited `workflow.checkpointed` handler writes before the next Omega step.
  Resumption validates the envelope, fixed workflow/package version and Omega's
  graph fingerprint, then invokes **Omega's** `resume`, not a custom scheduler.
- A process killed after durable analysis resumes with only the reviewer. The
  persisted NightProof run ID is stable; Omega assigns a fresh invocation ID.
- Completed runs return without model calls. Failures remain failures; a failed
  baseline is never considered a killed mutant.

This guarantees durable **step-boundary** progress, not exactly-once external
side effects. A killed in-flight pytest step may run again. Step 2 adds a per-run
SQLite lock and Omega's durable tool journal, but unknown in-flight model outcomes
still stop for review. Distributed leases, migrations beyond v1, retention/compaction
and corruption repair must precede unattended operation. Omega's memory
package supplies a local in-memory store; SQLite, not that store, is the durable
source of truth. Model memory/learning is disabled in the fixture agents.

## Full product expansion beyond the implemented sample

The sample now implements thin slices of planning, execution, generation,
verification and evidence. The following table describes their general-purpose
future contracts, not a claim that the full product is complete.

| Component                      | Future contract                                                                           |
| ------------------------------ | ----------------------------------------------------------------------------------------- |
| Repository Analysis Agent      | Read-only discovery, revision identity, runner and passing baseline evidence              |
| Mutation Planning Agent        | Rank controlled mutation candidates with explicit budgets                                 |
| Test Generation Agent          | Delegate targeted test-only edits to Tirion in an isolated copy                           |
| Independent Verification Agent | Independently rerun candidate on original and mutant; never trust generator verdicts      |
| Morning Report Agent           | Summarize measured outcomes and link evidence; label uncertain/equivalent cases           |
| Omega Workflow Orchestrator    | Extend this graph with real tools, bounded retries, approval and spend limits             |
| Mutation Execution Engine      | Copy source to per-experiment workspaces; compile and run targeted tests with hard limits |
| Persistent Checkpoint Manager  | Extend existing transactions with leases, heartbeats and journaled idempotency keys       |
| SonarQube Integration          | Submit completed test-only changes, persist analysis IDs and gate outcomes                |
| GitHub Integration             | Assemble a reviewable test-only patch; publish only when explicitly authorized            |
| Execution Evidence Store       | Immutable command/exit/duration/artifact records linked to experiments                    |
| Web Dashboard                  | Read-only run/evidence views over the same service, later; no separate microservice       |

No external target checkout is mutated directly. First copy an immutable revision;
perform mutations in disposable copies. Retain only candidate tests that pass the
original, fail the relevant mutant for the intended assertion, and pass the whole
original suite repeatedly. Invalid mutants, infra errors and timeouts stay separate
from kills. No autonomous production-code repair is planned for the test-only patch.

## Future algorithms and safe introduction order

1. **Duplicate detection:** canonical mutation identity from revision, normalized
   source location/operator/replacement. Keep equivalent-mutant review separate.
2. **Incremental caching:** include source, tests, dependencies, runner settings,
   tool versions and environment identity; invalidate conservatively.
3. **Risk prioritization:** combine uncovered boundaries, complexity and change
   history, with SonarQube findings as one more input; retain scoring features so rankings
   are explainable. SonarQube never decides whether a mutant was killed.
4. **Runtime-aware scheduling:** use measured baseline/test durations to fit a
   bounded run budget; begin with a single worker, no speculative parallelism.
5. **Adaptive retries:** classify transient infrastructure errors; use bounded
   exponential backoff and jitter, never retry an assertion failure into a pass.
6. **Weighted greedy set cover:** retain tests maximizing newly killed, risk-weighted
   mutants per runtime cost. Revalidate the minimized suite independently.
7. **Equivalent mutation review:** mark uncertain survivors explicitly, exclude no
   denominator silently, and retain human-review evidence.
8. **Idempotent crash recovery:** journal intended and completed external effects,
   retain stable experiment keys, use leases and reconcile interrupted work before
   starting the six-hour endurance milestone.

These are design commitments, not implemented algorithms or benchmark claims.
