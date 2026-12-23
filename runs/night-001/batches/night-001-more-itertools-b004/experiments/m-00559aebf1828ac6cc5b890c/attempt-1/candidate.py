# NOTE: for every integer r this change appears to be behaviour-preserving: with
# r == 0, both versions yield exactly one empty tuple, and negative integers yield
# nothing. No documented rule is broken, so this is likely an equivalent mutant.
# The test below tells the versions apart only through a non-integer r in (-1, 0),
# which is undocumented input. Reasoned from the source, not executed.
from more_itertools.more import distinct_permutations


def test_negative_fractional_r_yields_nothing():
    assert list(distinct_permutations([1, 0, 1], r=-0.5)) == []
