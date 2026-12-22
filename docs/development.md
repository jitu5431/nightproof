# Development

## Verified host and setup

Initial inspection found an empty Git repository on `main` with no commits.
The host reported macOS 26.6.2 ARM64, Node 22.20.0, npm 10.9.3,
Python 3.12.16 (`python3.12`), Git 2.51.1, GitHub CLI 2.106.1,
Docker CLI 29.10.1 and Tirion 0.5.0.983+a793bae22837.
Docker daemon availability is not required or claimed. Git identity was not changed.

```bash
npm ci
python3.12 -m venv .venv
.venv/bin/python -m pip install -r requirements-dev.txt
.venv/bin/python -m pip check
npm run verify:env
npm run check
```

`npm ci` consumes the checked-in lockfile; direct npm dependencies are exact pins.
`requirements-dev.txt` pins the resolved venv packages. There are no global installs.
Use `npm run dev` only when intentionally watching the demo; ordinary commands exit.

## Configuration

| Variable                           | Default       | Validation                                                                           |
| ---------------------------------- | ------------- | ------------------------------------------------------------------------------------ |
| `NIGHTPROOF_DATA_DIR`              | `.nightproof` | Nonblank, no NUL; resolved to absolute path                                          |
| `NIGHTPROOF_WORKERS`               | `1`           | Only `1` accepted in this milestone                                                  |
| `NIGHTPROOF_LOG_LEVEL`             | `info`        | `debug`, `info`, `warn`, `error`                                                     |
| `NIGHTPROOF_EXPERIMENT_TIMEOUT_MS` | `30000`       | Decimal integer, 100–300000 ms; Python suite and individual experiment test commands |

No `.env` loader runs. Set variables explicitly in your shell. Invalid values are
not echoed in error messages. The fixture's Omega steps separately have 10-second
timeouts, an eight-superstep ceiling and one turn per agent. These are finite demo
bounds, not a six-hour runtime budget. Tests have a two-minute outer deadline.

## Verified Omega 1.9.0 APIs

The installed `package.json` exports, `dist/*.d.ts` and official cookbook READMEs
were inspected before integration. All three requested packages are **1.9.0**:
`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`.
The core and SDK require Node >=22.18.0. No `@omega/*` npm dependency is installed.
Some upstream monorepo cookbook snippets use `@omega/core`; NightProof imports the
actual published `@future-agi/*` exports instead.

| Import                                                                                       | Actual use                                                            |
| -------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `@future-agi/omega-sdk`: `agent`                                                             | Build the analyst and reviewer; use their `.spec` values              |
| `@future-agi/omega-core`: `OmegaRuntime`, `ProviderRegistry`                                 | Register the two explicit providers and execute agent steps           |
| `@future-agi/omega-core/framework`: `defineWorkflow`, `inputStep`, `agentStep`, `outputStep` | Define a sequential graph and pass `nodes.analyse.content` to review  |
| `@future-agi/omega-core/workflow`: `AgentWorkflowRunner`                                     | `run(workflow, input)` and `resume(workflow, input, { checkpoint })`  |
| `@future-agi/omega-core/testing`: `scriptedModel`                                            | Labelled no-network fixtures; inspect requests and count actual calls |
| `@future-agi/omega-memory`: `InMemoryMemoryStore`                                            | Supply a local store to the runtime; no durable-memory claim          |

`onEvent` awaits `workflow.checkpointed` persistence. `maxConcurrency: 1` bounds
workflow execution. `drain: AbortSignal` provides the demonstration's clean pause.
The runtime uses `autoTracing: false` and `modelRetry: false`; agents explicitly
use `tools: []`, `memory: 'off'`, `learning: 'off'`. No provider credentials are
loaded or requested by this workflow.

The installed version is authoritative when current upstream documentation differs.
For example, the inspected cookbook describes an older app-level resume limitation;
NightProof directly uses the installed runner's verified `resume` method. Internal
files `runtime.d.ts`/`models.d.ts` are not public package subpaths, so their classes
are imported from the verified core root export instead.

### Local verification evidence

The initial demo produced: paused / one fixture call / checkpoint sequence 2;
resumed success / one call / sequence 5; completed replay / zero calls / sequence 5.
`tests/recovery.test.ts` verifies those transitions and an actual separate-process
SIGKILL. Those results prove orchestration and durable handoff, not live AI quality.
Upgrades require inspecting new declarations, rerunning recovery tests and versioning
the persisted workflow contract. Never set `allowGraphChange` to hide a mismatch.

## Step 2 integrations

`npm run experiment -- run <id>` executes the new sample workflow. `resume`,
`inspect` and `patch` use the same ID. `npm run experiment:built -- <command> <id>`
uses the compiled entrypoint after `npm run build`. The offline `demo` remains unchanged.
No new dependency was installed for this milestone.

Additional verified Omega APIs: SDK `tool`, core `ToolRegistry` and
`FileOmegaDurableTaskJournalStore`, and framework `toolStep`. A real
`AgentWorkflowRunner` sequences planner/writer/verifier, with the existing SQLite
checkpoint adapter and a stable journal run ID. There is no model provider in this
workflow's Omega registry: the writer invokes the real Tirion CLI, while planning
and correctness verification are deterministic tools.

Tirion 0.5.0.983+a793bae22837 was checked with `--help`, `help headless` and its
version-matched bundled docs (`docs/external/reference/cli.md`,
`docs/external/automate/headless.md`, `headless-internals.md`). The integration uses:

```text
tirion --prompt - --format result-json --mode ask --access manual
  --prompt-permission-mode fail-on-ask --deny-tool '*'
  --no-subagents --no-memory-auto-save --max-model-requests 1
  --max-output-tokens 1500 --reasoning-effort low --timeout 90 --ephemeral --quiet
```

The prompt is sent on stdin. The parent enforces a 100-second hard timeout and
512 KiB combined output cap. Accepted replies must report terminal success, one
model step, zero tool calls, and the requested deny-all/no-subagent restrictions.
Tirion itself accesses its existing authentication store; no credential is read or
printed by NightProof. Its trusted CLI environment is distinct from the minimal
HOME/environment used for every pytest subprocess. Do not supply credentials in
NightProof configuration or generated-test prompts.

See [experiment.md](experiment.md) for the narrowly bounded pre-dispatch storage
recovery used in the actual run. Quota, authentication, cancellation and uncertain
model outcomes are not automatically retried.

## Quality and dependency choices

TypeScript strict mode also enables unchecked-index protection, exact optional
properties, unused-code checks and consistent ESM imports. `skipLibCheck` skips
third-party declaration internals only, not NightProof code or integration call sites.
ESLint uses the strict type-checked preset with zero warnings; Prettier handles TS,
JSON, YAML and Markdown. Python remains a deliberately tiny Pytest fixture.

Node's native test runner and coverage avoid a separate test framework. An initial
c8 installation reported four moderate transitive advisories; it was removed, not
force-upgraded or allowlisted. Native coverage generates LCOV and enforces thresholds.
The final dependency audit is recorded in the milestone verification report.

All test children get an allowlisted environment and disposable HOME. This does
not restrict filesystem or network access by malicious code. Integrating external
targets or Tirion-generated tests requires an enforceable sandbox first.

## Git and CI

No commits or pushes are part of this milestone. `.gitignore` excludes `.env*`
(except the safe example), `.venv`, dependencies, build output, local databases,
coverage and runtime state. Preserve the existing identity when commits are later
approved. CI uses only `contents: read`, disables persisted checkout credentials,
requires no custom secrets and pins official actions to verified v7 commit SHAs.
The hosted workflow must still be run after the repository is published.
