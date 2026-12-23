No valid test exists for this change: it doesn't alter behaviour, so any test that passes on the current source also passes after it. I'm not submitting a test, because it would only look like coverage. This comes from reading the source you supplied; I ran nothing.

- **Where the condition differs:** `len(self) == len(strids) > 0` and `len(self) == len(strids) > -1` give different results only when both lengths are 0, meaning an empty `_ymd` with no labelled indices.
- **Current source, empty case:** no `len_ymd` branch matches, so `resolve_ymd` returns the initial `(None, None, None)`.
- **Changed source, empty case:** it calls `_resolve_from_stridxs({})`. The three-element branch is skipped, the assertion `0 == 0` holds, and `out` is `{}`. The three `out.get(...)` calls then return `(None, None, None)`.

Both versions return the same value, raise no exception and leave the object's state unchanged. `yearfirst` and `dayfirst` have no effect in this case. Public callers such as `parser().parse("10:00")` therefore can't see a difference either.

The only way to tell them apart is to detect the call to the private `_resolve_from_stridxs` method, for example by patching it. That breaks your rule against private names, and it would test an implementation detail, not a documented rule.

I recommend recording this mutant as **equivalent** and excluding it from the missed-rule count, rather than retrying the test.
