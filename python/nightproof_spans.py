"""Function spans of Python source text, for ordering mutants. Parse only.

This is separate from the mutation driver on purpose: the driver's hash is part of every stored
result, and ordering must never change what a mutant is or how it is judged.
"""

from __future__ import annotations

import ast
from collections.abc import Iterator
import json
import sys


ERROR_MESSAGE = "NightProof span helper rejected the request."


def _spans(node: ast.AST, prefix: str = "") -> Iterator[dict[str, object]]:
    for child in ast.iter_child_nodes(node):
        inner = prefix
        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            inner = f"{prefix}{child.name}."
        if isinstance(child, (ast.FunctionDef, ast.AsyncFunctionDef)):
            first = min([child.lineno, *(item.lineno for item in child.decorator_list)])
            yield {"name": inner[:-1], "start": first, "end": child.end_lineno}
        yield from _spans(child, inner)


def function_spans(source: str) -> list[dict[str, object]]:
    """Every function and method with its one-based first and last line, decorators included."""
    return list(_spans(ast.parse(source)))


def main(argv: list[str]) -> int:
    try:
        if argv != ["function_spans"]:
            raise ValueError("Unknown operation.")
        print(json.dumps(function_spans(json.load(sys.stdin)["source"])))
        return 0
    except (ValueError, KeyError, TypeError, SyntaxError, RecursionError):
        print(json.dumps({"error": ERROR_MESSAGE}))
        return 2


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
