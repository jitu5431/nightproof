# References and attribution

Research date: **2026-12-21**, using public GitHub documentation and installed
Omega **1.9.0** declarations. Remote `main` pages can change; these notes are a
record of inspected designs, not a claim to have reproduced upstream benchmarks.
All five requested repositories were accessible. None was cloned, vendored or
recycled as NightProof. Implementations here are original; upstream dependencies
retain their own licences independently of NightProof's MIT licence.

## Requested projects

### Adversarial testing — Franri3008

Source: <https://github.com/Franri3008/adversarial-testing> (README inspected).
GitHub identifies the repository as MIT licensed.

Learned: a generated test is judged by a deterministic runner: pass the reference,
fail the mutant. Generation and verification are distinct; a model verdict is not
evidence. The README also documents stale Python bytecode as a source of false
kills and explicitly labels offline stub demonstrations. NightProof follows the
verification contract as a future design and disables bytecode writes in fixture
subprocesses. No upstream test-generation code or prompts were copied.

### mutmut — boxed

Sources: <https://github.com/boxed/mutmut> and
<https://github.com/boxed/mutmut/blob/main/ARCHITECTURE.rst> (README and architecture
inspected). GitHub identifies BSD-3-Clause licensing.

Learned: copy sources into an isolated mutation directory; validate clean tests and
mutation activation; collect test reachability/durations; select tests that reach
the changed statement; retain per-mutant results for incremental execution.
The architecture describes Python 3.12 `sys.monitoring`, per-mutant process
isolation, fork/forkserver/spawn tradeoffs and scheduling based on measured runtime.
NightProof plans a simpler single-worker copy-and-spawn engine first, conservative
cache keys and later selective execution. It does not implement mutmut's machinery
or claim those optimizations in milestone 1.

### Mutahunter — codeintegrity-ai

Source: <https://github.com/codeintegrity-ai/mutahunter> (README inspected).
GitHub identifies **AGPL-3.0** licensing.

Learned: language-agnostic LLM mutation proposals must still be evaluated by real
build/test commands, with surviving/killed/timeout/compile-error classifications
and token-cost accounting. This informs future evidence taxonomy and budgets.
No AGPL code, prompts, fixtures or assets were incorporated or relicensed as MIT;
this was conceptual research only.

### CodeCureAgent — sola-st

Source: <https://github.com/sola-st/CodeCureAgent> (README inspected).
The repository has a licence file; its detailed terms were not evaluated for reuse,
and no code or assets were reused.

Learned: SonarQube warning classification and repair are distinct stages with bounded
cycles and repeated-action handling. The Java/Maven-specific evaluation setup is
not adopted; its recommended container footprint is inappropriate for this small
foundation. NightProof will use Sonar as an independent quality gate, not as proof
that a generated test kills a mutation. The README cites Joos, Bouzenia and Pradel,
"CodeCureAgent: Automatic Classification and Repair of Static Analysis Warnings"
(2026), <https://doi.org/10.1145/3808140>.

### Future AGI Omega

Source: <https://github.com/future-agi/omega> (README, package exports and installed
TypeScript declarations inspected). Apache-2.0 dependencies; licence notices remain
with their npm packages.

Focused cookbook study:

- [39 — crash-safe workflow](https://github.com/future-agi/omega/tree/main/examples/cookbook/39-crash-safe-workflow):
  awaited checkpoint events, runner resume, graph compatibility and the duplicate
  side-effect risk of interrupted steps. NightProof uses SQLite transactions instead
  of the recipe's file checkpoint saver.
- [41 — nightly scheduled agent](https://github.com/future-agi/omega/tree/main/examples/cookbook/41-nightly-scheduled-agent):
  stable schedule epochs, duplicate firings, durable queues, advancing schedule state
  only after success, and externally driven cron ticks. No scheduler is started here.
- [52 — supervise CLI subagents](https://github.com/future-agi/omega/tree/main/examples/cookbook/52-supervise-cli-subagents):
  bounded CLI workers, minimal environments, durable sessions, cancellation/replay,
  orphaned-work recovery and the distinction between local execution and real
  confinement. Tirion CLI delegation remains a future runtime integration.

The recipe documentation contains executable snippets and explicit test assertions;
NightProof inspected those docs but did not execute upstream example suites. The
published APIs were additionally verified against installed declarations and actual
NightProof integration tests. See [development](development.md) for exact imports.

## Sonar and CI documentation

Official sources inspected for the connection plan and workflow inputs:

- [SonarQube Cloud GitHub Actions](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/ci-based-analysis/github-actions-for-sonarcloud)
- [JavaScript/TypeScript coverage](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/test-coverage/javascript-typescript-test-coverage)
- [Analysis parameters](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/analysis-parameters/parameters-not-settable-in-ui)
- [Checkout](https://github.com/actions/checkout/), [setup-node](https://github.com/actions/setup-node/),
  [setup-python](https://github.com/actions/setup-python), [upload-artifact](https://github.com/actions/upload-artifact/).

CI action v7 tags were resolved using `git ls-remote` and pinned to those real commit
IDs. Documentation inspection and local equivalent checks do not constitute a
hosted GitHub Actions run or a completed SonarQube Cloud integration.
