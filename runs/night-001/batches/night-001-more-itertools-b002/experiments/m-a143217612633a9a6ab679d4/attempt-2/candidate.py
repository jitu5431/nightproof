# No valid test exists: this change is an equivalent mutant, so no test is provided.
#
# `step < 0` and `step <= 0` differ only when step == 0. _get_slice raises
# ValueError('slice step cannot be zero') for a zero step before it reaches the
# changed line. There, step is always > 0 or < 0, and both conditions give the
# same result, so return values, caching and source reads are all unchanged.
#
# Any test that passes on the current source also passes after the change. The
# only way to tell them apart is a contrived step object with inconsistent
# comparison operators, which is outside the allowed grammar and is not
# documented behaviour.
#
# Suggested action: mark this mutant as equivalent and don't retry it.
