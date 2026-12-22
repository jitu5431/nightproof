# Experiment sandbox

Every process that runs target code starts through `/usr/bin/sandbox-exec` with a profile
generated for that one execution: baselines, mutants, generated tests and before/after re-runs.
The code is in `src/execution/sandbox.ts`. Each profile is stored beside its evidence as
`<case>.sb`, and each receipt records the profile's version and hash.

The environment allowlist, disposable home and timeouts remain as extra layers.

## Profile

The profile starts from `(deny default)`, imports Apple's `system.sb`, and then applies:

| Access              | Rule                                                                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Network             | Denied completely, including localhost                                                                                                                 |
| Writes              | Only the disposable copy, which also holds the temporary directory; `/dev/null`                                                                        |
| Reads               | The copy, the target's venv, the Python installation, NightProof's driver and system libraries                                                         |
| Programs            | Only from the target's venv and the Python installation                                                                                                |
| Links and parents   | File details of the paths and links leading to Python. Their directories cannot be listed                                                              |
| Always denied, last | `~/.ssh`, `~/.aws`, `~/.config`, `~/.tirion`, `~/.claude`, `~/.gitconfig`, `~/.netrc`, `~/Library/Keychains`, NightProof's `.env` and its SQLite state |

There is no option to turn it off. If the wrapper is missing or the profile does not load, the
target code never starts and the execution is invalid. The driver also refuses to run when it
is told to be confined but can still list the directory above its copy.

## Proof

```bash
npm run target -- sandbox-proof <target> <proof-id>
```

The command runs each forbidden action as a test under the real profile, then the ordinary suite,
then two deliberately broken sandboxes. Results of 2026-12-22, kept in `.nightproof/runs/`:

| Proof                              | Result   | Ordinary suite                  |
| ---------------------------------- | -------- | ------------------------------- |
| `sandbox-proof-001` (boltons)      | Failed   | Python could not start          |
| `sandbox-proof-002` (boltons)      | 18 of 18 | 599 passed                      |
| `sandbox-proof-dateutil-001`       | 18 of 18 | 1,819 passed, 16 skipped        |
| `sandbox-proof-more-itertools-001` | 17 of 18 | 942 passed, 1 failed, 5 skipped |
| `sandbox-proof-more-itertools-002` | 18 of 18 | 938 passed, 5 skipped           |

In every passed proof these actions failed with `PermissionError`: connecting to a socket, binding
a socket, writing outside the copy, writing to `/private/tmp`, reading a stand-in secret, listing
the home directory, and opening each sensitive path that exists on this machine.

The first proof failed because the venv reaches Python through links outside every readable
directory. Only the details of those links were added; no other rule changed. The first
more-itertools proof failed on a doctest that upstream never runs, not on the sandbox; see
[target-more-itertools.md](target-more-itertools.md).

All 250 target executions of the three Step 4B benchmarks used the sandbox: 102 for boltons, 95 for
dateutil and 53 for more-itertools.

## Test generation

The Tirion process never runs generated code. NightProof starts it in an empty directory with only
`PATH`, `HOME`, `USER`, `TMPDIR` and two marker variables, plus `TIRION_HOME` if it is set:

```text
tirion --prompt - --format result-json --mode ask --access manual
  --prompt-permission-mode fail-on-ask --deny-tool '*' --no-subagents --no-memory-auto-save
  --max-model-requests 1 --max-output-tokens 1500 --reasoning-effort low --timeout 90
  --ephemeral --quiet
  --build-provider-profile claude-plan --build-base-model claude-opus-5-6
```

A reply is refused if Tirion reports a degraded sandbox, bypassed approvals or any tool call.
NightProof writes accepted text into the disposable copy, and the sandboxed verifier runs it.

## Limits

- `sandbox-exec` works only on macOS, and cannot start inside another sandbox. Real target runs
  must therefore be started from an ordinary Terminal, not from inside Tirion.
- Linux CI runs only NightProof's own bundled fixture, unconfined. It never runs a real target.
- Apple describes the profile language as private and subject to change. Run the proof again after
  a macOS update.
- CPU and memory are limited only by timeouts.
