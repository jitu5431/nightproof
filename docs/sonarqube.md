# SonarQube Cloud integration

- Organization: `jitu5431`; project key: `jitu5431_nightproof`
- Dashboard: <https://sonarcloud.io/summary/overall?id=jitu5431_nightproof&branch=main>
- Quality gate: the built-in **Sonar way**, unmodified

## Initial baseline

Recorded on 2026-12-22 from SonarQube Cloud's public API, before any remediation. The
raw responses are kept locally in `.nightproof/sonarqube/before/` (ignored by Git).

| Measure                      | Automatic analysis of `b9a269e9`          |
| ---------------------------- | ----------------------------------------- |
| Security rating              | C (2 vulnerabilities)                     |
| Reliability rating           | D (2 bugs)                                |
| Maintainability rating       | A (0 code smells)                         |
| Duplicated lines             | 0.0%                                      |
| Security hotspots            | 0                                         |
| Lines of code                | 4,008                                     |
| Coverage                     | None: automatic analysis cannot import it |
| Quality gate (API / UI)      | `NONE` / Not computed                     |
| Analysis warnings (UI count) | 2, listed below                           |

The two warnings are only visible when signed in; the project owner supplied their text:

1. Python 3.10 through 3.15 was assumed. `sonar.python.version=3.12` now sets the version.
2. Test files were detected without `sonar.tests`. Source and test paths are now declared.

## Result after remediation

Recorded on 2026-12-22 from the same API after the CI-based analysis of `5748444`
([Actions run](https://github.com/jitu5431/nightproof/actions/runs/51028856261)). The raw
responses are kept locally in `.nightproof/sonarqube/after/`.

| Measure                | Before (`b9a269e9`) | After (`5748444`)                    |
| ---------------------- | ------------------- | ------------------------------------ |
| Security rating        | C (2)               | A (0)                                |
| Reliability rating     | D (2)               | A (0)                                |
| Maintainability rating | A (0)               | A (0)                                |
| Duplicated lines       | 0.0%                | 0.0%                                 |
| Security hotspots      | 0                   | 0                                    |
| Coverage               | None                | 94.1% (95.6% lines, 88.0% branches)  |
| Coverage on new code   | None                | 95.2% of 19 new lines to cover       |
| Quality gate           | Not computed        | Passed, all six Sonar way conditions |
| Lines of code          | 4,008               | 2,510                                |

SonarQube closed all four original issues as `FIXED`. The line count is not a like-for-like
comparison: test files are now declared as tests, which SonarQube leaves out of lines of
code, and the source paths are listed explicitly. The scanner reported no files ignored
by exclusion patterns.

## Issues and remediation

| Rule                                  | Location                      | Cause                                                                    | Change                                                                                                                                |
| ------------------------------------- | ----------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------- |
| `pythonsecurity:S8707` path traversal | `python/nightproof_driver.py` | `--report` let a caller choose any path for the evidence file to replace | The driver has no path arguments. It writes a fixed `report.json` in its isolated working directory and refuses to overwrite a report |
| `typescript:S2871` (two findings)     | `src/experiment/python.ts`    | Two ID lists were compared by sorting them without a comparator          | Direct set comparison that also rejects duplicates; no ordering or locale is involved                                                 |
| `githubactions:S6505`                 | `.github/workflows/ci.yml`    | `npm ci` could run dependency lifecycle scripts                          | `npm ci --ignore-scripts`; a clean install, `tsx` and the build were verified without them                                            |

No issue was suppressed, marked as a false positive or excluded.

## CI-based analysis

The `sonarqube` job in `.github/workflows/ci.yml` runs after every existing gate passes.
It downloads the coverage measured by that same run and uses the official
`SonarSource/sonarqube-scan-action`, pinned to a commit. Settings are in
[`sonar-project.properties`](../sonar-project.properties):

- `coverage/lcov.info`: TypeScript coverage.
- `coverage/python.xml`: the sample, still held to its own 100% gate.
- `coverage/python-driver.xml`: the Python driver, including the subprocesses its tests
  start, with a 90% gate.
- There are no issue, file or coverage exclusions. `scripts/` and `src/cli.ts` have no
  coverage report, so SonarQube counts them as uncovered.
- `sonar.qualitygate.wait=true` fails the job when the gate fails.

The token exists only in the scanner step's environment. That job runs no project code
or tests. Fork and Dependabot pull requests cannot read the token and are not scanned.

### Required one-time setup

1. In the project's **Administration > Analysis Method**, turn off **Automatic Analysis**.
   Sonar documents that CI-based analysis fails while it is on.
2. In **Administration > New Code**, save **Previous version**.
3. Generate a token in the SonarQube Cloud account's **Security** page, then store it with
   `gh secret set SONAR_TOKEN --repo jitu5431/nightproof`. The command prompts for the
   value; never put it in a file, argument, log or chat.

The Sonar way gate only evaluates new code, so a first analysis has no gate result.

## Role in NightProof

SonarQube is an independent quality signal, alongside mutation testing:

- **Prioritization (planned, not implemented):** issue severity, complexity and coverage
  gaps are candidate inputs for ranking which code to mutate first. Each score must keep
  its inputs so that the ranking stays explainable.
- **Quality gate:** checks completed test-only changes.
- **Never a verdict on a mutant:** only independent pytest runs decide whether a generated
  test kills a mutation. A passing gate or high coverage does not prove that.

## Verified documentation

- [GitHub Actions integration](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/ci-based-analysis/github-actions-for-sonarcloud)
- [Automatic analysis and its conflict with CI-based analysis](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/automatic-analysis.md)
- [JavaScript/TypeScript LCOV coverage](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/test-coverage/javascript-typescript-test-coverage)
- [Project, authentication and quality-gate parameters](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/analysis-parameters/parameters-not-settable-in-ui)
