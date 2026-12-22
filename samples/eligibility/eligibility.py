"""NightProof sample fixture, not an external or production target repository."""


def is_eligible(age: int) -> bool:
    """Return whether age meets the documented minimum age of 18 years.

    Callers supply an integer age. Input coercion is outside this sample's scope.
    """
    return age >= 18
