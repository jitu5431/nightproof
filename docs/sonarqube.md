# SonarQube Cloud integration plan — not connected

No organization key, project key, token, cloud resource or successful scan is
invented. This milestone supplies local test/coverage evidence and CI only.
Actual SonarQube Cloud onboarding follows repository publication.

## Activation steps

1. Create/publish the GitHub repository only after human review and authorization.
2. Bind it to the real SonarQube Cloud organization/project. Record the actual
   `sonar.organization`, `sonar.projectKey` and account region from onboarding.
3. Choose **CI-based analysis** and disable automatic analysis for this project:
   the official coverage documentation requires CI-based report generation.
4. Select an approved authentication method from the account's tutorial: supported
   secretless analysis, or a least-privilege token stored as a GitHub Actions secret.
   Never put a token in a properties file, shell argument, test environment or chat.
5. Add the official SonarSource scanner action, verify its current inputs and pin a
   real release commit at activation time. Do not silently reuse a stale example tag.
6. Run the existing foundation gates first. Feed `coverage/lcov.info` through the
   verified `sonar.javascript.lcov.reportPaths` property. Import `coverage/python.xml`
   according to the then-current Python coverage setup, keeping sample coverage
   separate from core TypeScript quality. Do not count the two-test sample's 100%
   line coverage as mutation effectiveness.
7. Declare actual source/test roots. Exclude dependencies, venv, generated `dist`,
   runtime databases, coverage outputs and temporary mutation copies from source
   analysis, not genuine NightProof source files. Verify imported source paths.
8. Enable `sonar.qualitygate.wait=true` with a bounded `sonar.qualitygate.timeout`;
   the scanner must exit nonzero when the gate fails. Require that check for merge
   once the branch-protection configuration is approved. Do not add a dummy green
   check while the integration is absent.
9. Retain real analysis/task identifiers, commit identity, gate status and measured
   findings in the future evidence store/morning report. A submitted scan is not a
   completed passing gate.

## Security and resource boundaries

The initial workflow does not reference `SONAR_TOKEN` or publish patches. Future
scanner credentials belong only to a trusted scanner step, never the test runner.
Do not use `pull_request_target` to execute fork code with secrets. Establish a
separate, reviewed policy for untrusted PR scans. Keep permissions minimal and
run only one analysis at a time; prefer hosted CI rather than adding a local Sonar
server or Docker stack to the 8 GB laptop.

Required later: the actual repository, organization/project identifiers, region,
analysis permissions and the chosen authentication setup. None is needed to run
this milestone's offline tests or Omega workflow. Hosted scanning, gate reporting,
PR decoration and end-to-end authentication remain **unverified**.

## Verified documentation

- [GitHub Actions integration](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/ci-based-analysis/github-actions-for-sonarcloud)
- [JavaScript/TypeScript LCOV coverage](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/test-coverage/javascript-typescript-test-coverage)
- [Project, authentication and quality-gate parameters](https://docs.sonarsource.com/sonarqube-cloud/analyzing-source-code/analysis-parameters/parameters-not-settable-in-ui)

These are remote documentation sources inspected on 2026-12-21, not evidence of
an analysis against a NightProof project.
