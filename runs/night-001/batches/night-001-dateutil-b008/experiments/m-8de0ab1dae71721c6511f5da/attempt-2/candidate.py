# No regression test can satisfy this request: the change does not alter behaviour.
#
# In _resolve_from_stridxs, the line just before the changed one is:
#     assert len(missing) == len(key) == 1
# So `key` always has exactly one element when the changed line runs, and for a
# one-element list key[0] and key[-1] are the same object. If `key` had any
# other length, the assert would raise AssertionError before that line, both
# with and without the change.
#
# Every input therefore gives the same result or exception in both versions, so
# any test that passes on the current source also passes after the change. This
# also explains why the previous test was rejected.
#
# No test_ function is included, because it could not detect this change.
# Suggested action: record this mutant as equivalent and exclude it, rather than
# retrying.
