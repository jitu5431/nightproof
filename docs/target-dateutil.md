# Target: dateutil

The conditional second target. It was introduced only because boltons alone projects to 1.77 h of
the required 8.75 h; see [target-boltons.md](target-boltons.md) for the method, the trust basis
and the combined projection. Configuration: [`targets/dateutil.json`](../targets/dateutil.json).

| Item           | Value                                                                                                            |
| -------------- | ---------------------------------------------------------------------------------------------------------------- |
| Repository     | <https://github.com/dateutil/dateutil>                                                                           |
| Pinned commit  | `b06a4e661a5439e7214497413363c81686d8e1e0`                                                                       |
| Licence        | Apache-2.0 or BSD-3-Clause, `LICENSE` SHA-256 `ba00f51a0d92823b5a1cde27d8b5b9d2321e67ed8da9bc163eff96d5e17e577e` |
| Existing suite | 7 test files                                                                                                     |
| Timeouts       | 10 s per test, 300 s per run                                                                                     |
| Concurrency    | 1                                                                                                                |

```bash
npm run target -- setup dateutil
npm run target -- benchmark dateutil <run-id> --count 30 --seed 20261223
```

Environment sanitisation alone is not a security boundary for arbitrary untrusted repositories.
Since Step 4B, every target process also runs inside the [experiment sandbox](sandbox.md).

## Test environment

- `freezegun` depends on the published `python-dateutil`. Installing that could hide mutants, so
  requirements are installed without dependencies and setup refuses a venv that contains it.
  `freezegun` uses the copy under test instead.
- `pytest-cov` is loaded explicitly because dateutil's `conftest.py` uses its `no_cover` mark.
  Without it the first baseline (`dateutil-benchmark-001`) stopped, as intended.

## Exclusions

| Excluded                                              | Reason                                           |
| ----------------------------------------------------- | ------------------------------------------------ |
| `tz/`, `zoneinfo/`, `_tzdata_impl.py`, `tzwin.py`     | Time-zone data, environment and operating system |
| `test_tz.py`, `test_tzfile.py`, `test_tzpath_data.py` | Test the excluded time-zone modules              |
| `test_imports.py`, `test_import_star.py`              | Subprocesses and installed package metadata      |
| `tests/property/`                                     | Randomised inputs                                |
| `docs/`                                               | Documentation exercises, not library tests       |

No individual test was excluded: none failed or changed outcome between the two clean runs.

## Step 4 results, 2026-12-22

**Baseline:** 1,819 passed, 0 failed, 16 skipped or expected failures, in both runs (1.52 s and
1.46 s).

**Benchmark `dateutil-benchmark-002`:** 977 candidates, 30 sampled with seed `20261222`, no model
calls.

| Killed | Survived | Uncertain | Invalid | Median | p90     |
| ------ | -------- | --------- | ------- | ------ | ------- |
| 19     | 9        | 0         | 2       | 3.16 s | 10.74 s |

Both invalid mutants made a test exceed its 10 s limit, which is not counted as a kill.

## Step 4B results, 2026-12-22

All 95 target executions of `dateutil-expanded-001` ran in the sandbox. Seed `20261223`; the 30
mutants of Step 4 were not sampled again.

**Baseline:** 1,819 passed, 16 skipped or expected failures in both runs (1.58 s and 1.71 s).

**Enumeration:** 3,462 edits considered, 113 dropped as duplicate bytecode, 58 skipped by region
(43 `__repr__`/`__str__`, 8 warnings, 7 string formatting), **3,291 candidates**.

| Sampled | Killed | Survived | Uncertain | Invalid | Median | p90     |
| ------- | ------ | -------- | --------- | ------- | ------ | ------- |
| 30      | 22     | 7        | 0         | 1       | 3.57 s | 22.39 s |

The invalid mutant is a timeout: `_parser.py:818`, `i += 2` to `i -= 2`, exceeded the 10 s test
limit and took 10.9 s.

| Survivor given to Tirion  | Module    | Calls | Cycle  | Result              |
| ------------------------- | --------- | ----- | ------ | ------------------- |
| `boolean-operand-removal` | `rrule`   | 2     | 26.6 s | Possibly equivalent |
| `comparison`              | `_parser` | 1     | 13.0 s | Accepted            |
| `condition-negation`      | `rrule`   | 2     | 28.6 s | Accepted            |
| `constant-boundary`       | `_parser` | 2     | 29.7 s | Possibly equivalent |
| `identity`                | `_parser` | 1     | 17.3 s | Accepted            |

**Before/after:** detection rose from 22 of 27 (81%) to 25 of 27 (93%). Two possibly equivalent
mutants are left out, and one invalid mutant is reported separately.

The run stopped once: a second attempt spent its whole output limit on reasoning and returned no
test. That is now recorded as a failed attempt, and the run was resumed without another call.
