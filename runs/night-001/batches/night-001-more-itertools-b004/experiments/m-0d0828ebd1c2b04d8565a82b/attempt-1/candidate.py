# NOTE: for every integer r, this change is behaviourally equivalent: r=0 yields
# exactly one empty tuple before and after it. No documented rule is broken.
# The only difference in results found by reading the source is a zero that is
# not an int (0.0), which works now and raises TypeError after the change. That
# is undocumented, incidental behaviour (itertools.permutations rejects a float
# r), so consider classifying this mutant as equivalent instead of keeping this test.
from more_itertools.more import distinct_permutations


def test_zero_length_with_float_zero_yields_one_empty_permutation():
    assert list(distinct_permutations([1, 2], r=0.0)) == [()]
