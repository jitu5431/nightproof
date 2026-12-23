# No valid test exists: this change does not alter behaviour, so no test can fail after it.
#
# `step <= 0` differs from `step < 0` only when step == 0. But _get_slice has
# already raised ValueError('slice step cannot be zero') before
# has_negative_index is computed. At that line step is always > 0 or < 0, so
# both conditions give the same result, cache the same items and return the
# same slice.
#
# Only a contrived step object with inconsistent comparison operators could tell
# them apart. That is not a documented rule, and it would sidestep the ban on
# classes and helpers.
#
# A test such as `with pytest.raises(ValueError): p[::0]` passes both before and
# after the change, so I am not submitting it as a regression test.
# This mutant should be marked as equivalent and skipped.
