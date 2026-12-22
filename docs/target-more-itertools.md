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

**Benchmark `more-itertools-expanded-001`:** 30 mutants, seed `20261223`, no model calls. The process
stopped at about 19:40 IST after 14 experiments (9 killed, 3 survived, 2 invalid). NightProof
recorded no error, and the cause is unknown. The final figures are not measured yet.
