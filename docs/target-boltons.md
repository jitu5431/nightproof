# Target: boltons

Real third-party target evidence, separate from the labelled sample in
[experiment.md](experiment.md). Configuration: [`targets/boltons.json`](../targets/boltons.json).

| Item           | Value                                                                                              |
| -------------- | -------------------------------------------------------------------------------------------------- |
| Repository     | <https://github.com/mahmoud/boltons>                                                               |
| Pinned commit  | `d31d821d56c8f7756af9c30a864077f2e5855321`                                                         |
| Licence        | BSD-3-Clause, `LICENSE` SHA-256 `c301912653a8d8c99eab6212aa3aea8d164ea249d8ad53c941e0558a0a5ac1e3` |
| Python         | 3.12, in its own venv with exact pins; boltons itself is never installed                           |
| Existing suite | 19 test files plus the doctests of 17 modules, as upstream runs them                               |
| Timeouts       | 5 s per test, 120 s per run                                                                        |
| Concurrency    | 1                                                                                                  |

## Trust basis

boltons is widely used, permissively licensed, pure Python, and pinned to a commit whose
upstream CI passed. **Environment sanitisation alone is not a security boundary for arbitrary
untrusted repositories.** Test processes get no credentials, a throwaway home and timeouts,
but they are not confined by NightProof itself.

NightProof never contacts upstream beyond the clone. Each run keeps a copy of the licence
beside its mutant diffs and generated tests.

## Commands

```bash
npm run target -- setup boltons
npm run target -- investigate boltons <run-id> [--model <provider-profile>/<base-model>]
npm run target -- benchmark boltons <run-id> --count 30 --seed 20261222
npm run target -- resume <run-id> [--retry-preflight] [--model ...]
npm run target -- inspect <run-id>
npm run target -- project <investigation-run> <benchmark-run>...
```

Only `setup` needs the network, and only `investigate` can call a model. `--retry-preflight`
retries a call only if its receipt proves that no model step ran. The refused call stays on
record and still counts against the budget.

## How a mutant is judged

1. The pin and licence hash are checked, and a fresh copy is exported for every execution.
2. The clean suite runs twice with `TZ=UTC`, a fixed locale and `PYTHONHASHSEED=0`. Every
   outcome must match, nothing may fail, and the copy must be unchanged afterwards.
3. Comparison operators are swapped, and single `and`/`or` operands are removed, at their exact
   AST position. Results that do not parse, or repeat another mutant, are recorded as rejected.
4. **Killed** needs the same tests to fail in two runs. A different rerun is **uncertain**.
   Timeouts, crashes and collection errors are **invalid**.
5. After every run the driver lists where the package was imported from. Anything outside the
   copy makes the run invalid, so an installed package can never hide a mutant.
6. A survivor with a documented rule goes to Tirion, at most twice. A test is accepted only if
   it passes three times on the original, fails twice on the mutant at one of its own
   assertions, and passes with the complete suite. An exception raised by the mutated code
   inside an asserted call also counts as failing at that assertion.

The plan, SQLite ledger, final checkpoint and patches are compared at the end of every run and
by `inspect`.

## Exclusions

| Module                   | Reason                                        |
| ------------------------ | --------------------------------------------- |
| `debugutils`             | Signals, the interactive debugger and tracing |
| `deprutils`              | Replaces modules in the running interpreter   |
| `ecoutils`               | Reports the host, user, network and platform  |
| `excutils`, `tbutils`    | Depend on live interpreter tracebacks         |
| `fileutils`, `pathutils` | Filesystem, home and working directory        |
| `gcutils`                | Garbage-collector state and timing            |
| `ioutils`, `mboxutils`   | Temporary files                               |
| `jsonutils`              | Reads files                                   |
| `socketutils`            | Network sockets and timeouts                  |

Their tests are not selected. No individual test was excluded: none failed or changed outcome.

## Recorded results, 2026-12-22

**Baseline:** 599 passed, 0 failed, 0 skipped in both runs (2.09 s and 2.01 s).

**Investigation `boltons-investigate-001`:**

| Mutant in `boltons/mathutils.py`                     | Existing suite | Outcome                                              |
| ---------------------------------------------------- | -------------- | ---------------------------------------------------- |
| Line 66, `clamp`: `upper < lower` to `<=`            | Survived       | Generated test accepted on its first attempt         |
| Line 166, `Bits.__init__`: `val >= 2 ** len_` to `>` | Killed twice   | By `test_bits_len_bound`: `DID NOT RAISE ValueError` |

| Tirion call (UTC) | Model             | Duration | Exit | Result                                  |
| ----------------- | ----------------- | -------- | ---- | --------------------------------------- |
| 11:02:22          | `gpt-6-astra`     | 64.1 s   | 1    | Refused: quota exhausted, no model step |
| 11:11:25          | `claude-opus-5-6` | 5.3 s    | 0    | Test generated                          |

The accepted test, written by Tirion and stored as a test-only patch:

```python
from boltons.mathutils import clamp


def test_clamp_equal_bounds():
    assert clamp(5, 3, 3) == 3
    assert clamp(1, 3, 3) == 3
    assert clamp(3, 3, 3) == 3
```

**Benchmark `boltons-benchmark-001`:** 815 candidates, of which 30 were sampled with seed
`20261222`. Systematic sampling over candidates ordered by module and operator allocates the
sample proportionally to both.

| Killed | Survived | Uncertain | Invalid | Median | p90    |
| ------ | -------- | --------- | ------- | ------ | ------ |
| 18     | 12       | 0         | 0       | 4.22 s | 4.40 s |

**Recovery `boltons-recovery-001`:** killed with SIGKILL during its fourth of eight experiments,
then resumed with the same ID. `after-kill.json` and `after-resume.json` in the run directory
hold the ledger before and after.

## Workload for a seven-hour run

Required: 7 h × 1.25 = **8.75 h**. Work = candidates × median time + candidates × survival rate ×
survivor cycle. The only measured survivor cycle is 9.0 s (5.3 s generation, 3.7 s verification).

| Target                         | Existing-suite work    | Survivor work              | Total      |
| ------------------------------ | ---------------------- | -------------------------- | ---------- |
| boltons                        | 815 × 4.223 s = 0.96 h | 815 × 0.4 × 9.0 s = 0.82 h | 1.77 h     |
| [dateutil](target-dateutil.md) | 977 × 3.159 s = 0.86 h | 977 × 0.3 × 9.0 s = 0.73 h | 1.59 h     |
| **Combined**                   |                        |                            | **3.36 h** |

**Neither target nor both together fill 8.75 h; the shortfall is 5.39 h.** Using mean instead of
median times gives about 3.7 h. The survivor figures rest on one cycle, and assume that every
survivor has a documented rule and is not an equivalent mutant, so they are an upper-end guess.
