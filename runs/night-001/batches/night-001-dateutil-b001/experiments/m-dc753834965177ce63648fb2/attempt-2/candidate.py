# No valid regression test exists: this change is an equivalent mutant.
#
# "y > 1600" and "y > 1601" differ only for 1600 < y <= 1601, i.e. year 1601.
# For that year, y//100 == 16, so the guarded statement computes:
#     e = 10 + 16 - 16 - (16 - 16)//4 = 10
# This is the value e already has when the branch is skipped.
#
# easter(1601, EASTER_ORTHODOX) therefore returns the same date with or without
# the change, and all other years take the same branch in both versions.
# Methods 1 and 3 never reach this code.
#
# Any assertion that passes on the current source also passes on the changed
# source, so no test is included. This mutant should be marked as equivalent
# and excluded, not retried.
