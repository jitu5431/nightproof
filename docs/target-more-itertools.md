# Target: more-itertools

The third target. It was added because the conservative projection for boltons and dateutil is
7.25 h of the required 8.75 h; see [target-boltons.md](target-boltons.md) for the method and
[sandbox.md](sandbox.md) for the confinement. Configuration:
[`targets/more-itertools.json`](../targets/more-itertools.json).

| Item           | Value                                                                                     |
| -------------- | ----------------------------------------------------------------------------------------- |
| Repository     | <https://github.com/more-itertools/more-itertools>                                        |
| Pinned commit  | `38a26e64cb4527d8130cc1c64bb182cd3841946e`                                                |
| Licence        | MIT, `LICENSE` SHA-256 `09f1c8c9e941af3e584d59641ea9b87d83c0cb0fd007eb5ef391a7e2643c1a46` |
| Python         | 3.12, in its own venv with exact pins; more-itertools itself is never installed           |
| Existing suite | 2 test files plus the doctests of both modules, as upstream runs them                     |
| Timeouts       | 10 s per test, 300 s per run                                                              |
| Concurrency    | 1: an 8 GB machine that already reported memory pressure                                  |

```bash
npm run target -- setup more-itertools
npm run target -- benchmark more-itertools <run-id> --count 30 --seed 20261223
```

## Test environment

- The project has no pytest settings. Each copy gets an empty `pytest.ini`, because pytest would
  otherwise search parent directories, which the sandbox denies.
- pytest also collects docstrings in test files. Upstream's own loaders run only the doctests of
  the two library modules, so five doctests in `tests/test_more.py` are deselected. Each receipt
  lists them under `doctestsOutsideScope`. One of them, `IterOnlyRange`, fails by design.

## Exclusions

No module is excluded: both are pure logic. No other test is excluded, because none failed or
changed outcome between the two clean runs.

## Recorded results, 2026-12-22

**Baseline:** 938 passed, 0 failed, 5 skipped in both sandboxed runs (12.90 s and 12.61 s).

**Enumeration:** 2,075 edits considered, 140 dropped as duplicate bytecode, 4 skipped in
`__repr__`, **1,931 candidates**.

**Benchmark `more-itertools-expanded-001`:** 30 mutants, seed `20261223`, no model calls. All 53
target executions ran in the sandbox.

| Sampled | Killed | Survived | Uncertain | Timed out | Otherwise invalid | Median  | p90     |
| ------- | ------ | -------- | --------- | --------- | ----------------- | ------- | ------- |
| 30      | 21     | 5        | 0         | 4         | 0                 | 25.09 s | 28.83 s |

A timeout is invalid, never a kill. The four took 624.1 s (10.4 minutes) together:

| Mutant                                                             | Limit reached | Time    |
| ------------------------------------------------------------------ | ------------- | ------- |
| `more.py:2454`, `numeric_range._len`: `+=` to `-=`                 | 10 s per test | 11.0 s  |
| `more.py:2354`, `numeric_range.__init__`: `>` to `<=`              | 10 s per test | 11.7 s  |
| `more.py:866`, `distinct_permutations._partial`: condition negated | 300 s per run | 301.3 s |
| `recipes.py:1063`, `_factor_pollard` (Pollard's rho): `%` to `*`   | 300 s per run | 300.1 s |

**Interruption and recovery:** the process stopped at about 19:40 IST, during experiment 15. NightProof
recorded no error, and the cause is unknown. The run was later resumed with the same ID:

- `before-resume.json` and `after-resume.json` hold the ledger. The 14 finished experiments have
  identical rows, including their timestamps and single attempt.
- All 30 experiments have exactly one completion event. Only the interrupted one ran again.
- `before-resume.sha256` lists 76 evidence files. 75 are unchanged. The other is the interrupted
  experiment's sandbox profile, which its retry wrote again for a new disposable copy.
