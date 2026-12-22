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
untrusted repositories.** Test processes get no credentials, a throwaway home and timeouts, and
since Step 4B every one of them runs inside the [experiment sandbox](sandbox.md). The Step 4
results below were recorded before that.

NightProof never contacts upstream beyond the clone. Each run keeps a copy of the licence
beside its mutant diffs and generated tests.

## Commands

```bash
npm run target -- setup boltons
npm run target -- sandbox-proof boltons <proof-id>
npm run target -- investigate boltons <run-id>
npm run target -- benchmark boltons <run-id> --count 30 --seed 20261223 \
  [--generate N] [--exclude-run ID] [--with-run ID]
npm run target -- resume <run-id> [--retry-preflight]
npm run target -- inspect <run-id>
npm run target -- project-conservative --safe-calls N <benchmark-run>...
```

Only `setup` needs the network. Only `investigate` and `benchmark --generate` can call a model,
and only `claude-plan/claude-opus-5-6`. Run target commands from an ordinary Terminal, because the
sandbox cannot start inside another one.

### Model limits

- At most 2 attempts per survivor, 10 calls per run and 20 calls per hour across all runs.
- A quota refusal marks the survivor deferred, and other work continues. It is retried only after
  the stated reset time, or after 15 minutes, doubling to at most 60.
- A run waits at most 30 minutes at a time and at most twice. Waiting is logged separately and
  never counted as work.
- `--retry-preflight` retries a storage failure only if its receipt proves that no model step ran.

## How a mutant is judged

1. The pin and licence hash are checked, and a fresh copy is exported for every execution.
2. The clean suite runs twice with `TZ=UTC`, a fixed locale and `PYTHONHASHSEED=0`. Every
   outcome must match, nothing may fail, and the copy must be unchanged afterwards.
3. Mutants are made at exact AST positions, in a fixed order. See [operators](#operators).
4. **Killed** needs the same tests to fail in two runs. A different rerun is **uncertain**.
   Timeouts, crashes and collection errors are **invalid**.
5. After every run the driver lists where the package was imported from. Anything outside the
   copy makes the run invalid, so an installed package can never hide a mutant.
6. A selected survivor goes to Tirion, at most twice. A test is accepted only if
   it passes three times on the original, fails twice on the mutant at one of its own
   assertions, and passes with the complete suite. An exception raised by the mutated code
   inside an asserted call also counts as failing at that assertion.

7. A survivor without an accepted test after two attempts is **possibly equivalent**: an item to
   review, not a success or a failure.
8. The before/after stage runs earlier survivors against the suite plus all accepted tests, under
   its own experiment IDs. Detection is killed ÷ (killed + survived), without possibly equivalent
   mutants.

The plan, SQLite ledger, final checkpoint and patches are compared at the end of every run and
by `inspect`.

## Operators

| Operator                              | Change                                                                |
| ------------------------------------- | --------------------------------------------------------------------- |
| `comparison`                          | `<`, `<=`, `>`, `>=`, `==`, `!=` to the boundary and the negated form |
| `boolean-operand-removal`             | One operand of `and`/`or` removed                                     |
| `boolean-operator`, `boolean-literal` | `and` ↔ `or`; `True` ↔ `False` in conditions and returns              |
| `arithmetic`, `unary-minus-removal`   | `+` ↔ `-`, `*` to `/`, `//` ↔ `/`, `%` to `*`; `-x` to `x`            |
| `constant-boundary`                   | `n` to `n+1` and `n-1` in comparisons, `range()`, slices and indexes  |
| `condition-negation`, `not-removal`   | `if`, `while` and ternary conditions negated; `not` removed           |
| `membership`, `identity`              | `in` ↔ `not in`; `is` ↔ `is not`                                      |
| `return-negation`, `return-none`      | Boolean results negated; documented results replaced with `None`      |

Before execution, an edit is dropped if it does not parse, repeats a source text, or compiles to
the same bytecode as the original or an earlier mutant. Edits in string formatting, logging,
warnings, `__repr__`/`__str__`, annotations, `TYPE_CHECKING` and main guards, and in code used only
by excluded modules, are skipped. Every one is stored in the manifest with its reason.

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

## Step 4 results, 2026-12-22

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

## Step 4B results, 2026-12-22

All 102 target executions of `boltons-expanded-001` ran in the sandbox. Seed `20261223`; the 40
mutants of Step 4 were not sampled again.

**Baseline:** 599 passed in both runs (2.14 s and 2.07 s), the same as in Step 4.

**Enumeration:** 3,815 edits considered, 369 dropped as duplicate bytecode, 156 skipped by region
(132 string formatting, 22 `__repr__`/`__str__`, 2 main guards), 1 that does not parse, **3,289
candidates**.

| Sampled | Killed | Survived | Uncertain | Invalid | Median | p90    |
| ------- | ------ | -------- | --------- | ------- | ------ | ------ |
| 30      | 18     | 11       | 0         | 1       | 4.31 s | 4.61 s |

The invalid mutant is not a timeout: `namedutils.py:171`, index `0` to `1`, made test collection fail.

| Survivor given to Tirion  | Module       | Calls | Cycle  | Result              |
| ------------------------- | ------------ | ----- | ------ | ------------------- |
| `arithmetic`              | `iterutils`  | 2     | 27.4 s | Possibly equivalent |
| `boolean-literal`         | `listutils`  | 1     | 8.3 s  | Accepted            |
| `boolean-operand-removal` | `tableutils` | 1     | 11.1 s | Accepted            |
| `comparison`              | `timeutils`  | 1     | 12.4 s | Accepted            |
| `condition-negation`      | `urlutils`   | 1     | 11.8 s | Accepted            |

**Before/after**, including both Step 4 investigation mutants and the accepted `clamp` test:
detection rose from 19 of 30 (63%) to 24 of 30 (80%). One possibly equivalent mutant is left out,
and one invalid mutant is reported separately.

## Conservative workload for a seven-hour run

Required: **8.75 h** in total, and **7.25 h** of execution alone in case no model call is possible.
The figures use median times, the lower end of the 95% Wilson interval for survival, and survivor
work for only 14 Tirion calls: the number made in Step 4B, all without a quota refusal. The real
quota limit is unknown. The median survivor cycle is 13.0 s over 10 measured survivors, with 1.4
calls each. 3 of 10 were possibly equivalent, which equals the assumed minimum of 30%; their cost
is already in the measured cycles.

boltons and dateutil alone gave 7.20 h of execution and 7.25 h in total, short on both measures, so
[more-itertools](target-more-itertools.md) was added. The table leaves out every mutant that any
stored run has already executed: 70, 60 and 30.

| Target                                     | Execution                   | Survivors | Before/after | Total       |
| ------------------------------------------ | --------------------------- | --------- | ------------ | ----------- |
| boltons                                    | 3,219 × 4.309 s = 3.853 h   | 0.036 h   | 0.012 h      | 3.902 h     |
| [dateutil](target-dateutil.md)             | 3,231 × 3.566 s = 3.200 h   | 0         | 0.005 h      | 3.205 h     |
| [more-itertools](target-more-itertools.md) | 1,901 × 25.094 s = 13.251 h | 0         | 0            | 13.251 h    |
| **All three**                              | **20.30 h**                 | 0.036 h   | 0.018 h      | **20.36 h** |

**Both requirements are met.** Survival lower bounds are 21.9%, 11.8% and 7.3%. All 14 calls are
assigned to boltons.

```bash
npm run target -- project-conservative --safe-calls 14 \
  --exclude-run boltons-benchmark-001 --exclude-run boltons-recovery-001 \
  --exclude-run boltons-investigate-001 --exclude-run dateutil-benchmark-002 \
  boltons-expanded-001 dateutil-expanded-001 more-itertools-expanded-001
```

### Timeout overhead, not counted above

| Target         | Timed out | Measured | If the sampled rate continues |
| -------------- | --------- | -------- | ----------------------------- |
| boltons        | 0 of 30   | 0 s      | 0 h                           |
| dateutil       | 1 of 30   | 10.9 s   | 0.33 h                        |
| more-itertools | 4 of 30   | 624.1 s  | 10.99 h                       |

The last column rests on five mutants, so it is only a rough warning: a long run may spend much of
its time on more-itertools mutants that never finish. The execution hours count each remaining
mutant at the median time. Removing the sampled share of timeouts still leaves 18.4 h.

## Step 4 workload estimate, superseded

This estimate used two operators only. Required: 7 h × 1.25 = **8.75 h**. Work = candidates × median time + candidates × survival rate ×
survivor cycle. The only measured survivor cycle is 9.0 s (5.3 s generation, 3.7 s verification).

| Target                         | Existing-suite work    | Survivor work              | Total      |
| ------------------------------ | ---------------------- | -------------------------- | ---------- |
| boltons                        | 815 × 4.223 s = 0.96 h | 815 × 0.4 × 9.0 s = 0.82 h | 1.77 h     |
| [dateutil](target-dateutil.md) | 977 × 3.159 s = 0.86 h | 977 × 0.3 × 9.0 s = 0.73 h | 1.59 h     |
| **Combined**                   |                        |                            | **3.36 h** |

**Neither target nor both together fill 8.75 h; the shortfall is 5.39 h.** Using mean instead of
median times gives about 3.7 h. The survivor figures rest on one cycle, and assume that every
survivor has a documented rule and is not an equivalent mutant, so they are an upper-end guess.
