"""Python 3.12 adapter for pinned targets: mutations, prompt context, test validation, pytest.

Mutations are located by AST position and applied as text edits, so formatting and comments
survive. An edit is accepted only if the result parses to exactly the intended tree.
Target source is never executed here, except by the ``pytest`` command.
"""

from __future__ import annotations

import argparse
import ast
import base64
from bisect import bisect_right
from collections.abc import Iterator
from dataclasses import dataclass, replace
import difflib
import hashlib
import io
import json
import os
from pathlib import Path
import re
import signal
import sys
import threading
import time
import tokenize
from types import CodeType
import warnings

from nightproof_driver import (
    ERROR_MESSAGE,
    REPORT_NAME,
    _ArgumentParser,
    _atomic_json,
    _is_docstring,
    _parse,
    _plain_arguments,
    _without_docstring,
    empty_result,
    evidence_plugin,
)


# Operator text, then its replacements: the boundary change first, then the negation.
COMPARISONS: dict[type[ast.cmpop], tuple[str, tuple[type[ast.cmpop], ...]]] = {
    ast.Lt: ("<", (ast.LtE, ast.GtE)),
    ast.LtE: ("<=", (ast.Lt, ast.Gt)),
    ast.Gt: (">", (ast.GtE, ast.LtE)),
    ast.GtE: (">=", (ast.Gt, ast.Lt)),
    ast.Eq: ("==", (ast.NotEq,)),
    ast.NotEq: ("!=", (ast.Eq,)),
}
ARITHMETIC: dict[type[ast.operator], tuple[str, type[ast.operator]]] = {
    ast.Add: ("+", ast.Sub),
    ast.Sub: ("-", ast.Add),
    ast.Mult: ("*", ast.Div),
    ast.FloorDiv: ("//", ast.Div),
    ast.Div: ("/", ast.FloorDiv),
    ast.Mod: ("%", ast.Mult),
}
# Kind, the words that make up the operator, its replacement text and its replacement node.
RELATIONS: dict[type[ast.cmpop], tuple[str, str, type[ast.cmpop]]] = {
    ast.In: ("membership", "not in", ast.NotIn),
    ast.NotIn: ("membership", "in", ast.In),
    ast.Is: ("identity", "is not", ast.IsNot),
    ast.IsNot: ("identity", "is", ast.Is),
}
PREDICATES = frozenset({"all", "any", "bool", "callable", "hasattr", "isinstance", "issubclass"})
LOG_METHODS = frozenset({
    "critical", "debug", "error", "exception", "info", "log", "warning",
})
FUNCTIONS = (ast.FunctionDef, ast.AsyncFunctionDef)
DEFINITIONS = (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)
SELECTION = re.compile(r"(?:[A-Za-z0-9_]+/)*[A-Za-z0-9_]+\.py(?:::[^/\\\x00]+)?")
MAX_CONTEXT = 8000
BUILTINS = frozenset({
    "abs", "all", "any", "bool", "bytes", "dict", "enumerate", "float", "frozenset", "int",
    "isinstance", "iter", "len", "list", "max", "min", "next", "range", "repr", "reversed",
    "set", "sorted", "str", "sum", "tuple", "zip",
})
EXCEPTIONS = frozenset({
    "ArithmeticError", "AttributeError", "Exception", "IndexError", "KeyError", "LookupError",
    "OverflowError", "StopIteration", "TypeError", "ValueError", "ZeroDivisionError",
})
PYTEST_NAMES = frozenset({"approx", "raises"})
# Everything a generated test may contain; any other syntax is rejected.
TEST_SYNTAX = (
    ast.Assert, ast.Assign, ast.For, ast.With, ast.withitem, ast.Expr, ast.Constant, ast.Name,
    ast.Attribute, ast.Call, ast.keyword, ast.Compare, ast.BoolOp, ast.UnaryOp, ast.BinOp,
    ast.List, ast.Tuple, ast.Dict, ast.Set, ast.Subscript, ast.Slice, ast.Starred, ast.Lambda,
    ast.arguments, ast.arg, ast.ListComp, ast.SetComp, ast.DictComp, ast.GeneratorExp,
    ast.comprehension, ast.expr_context, ast.boolop, ast.cmpop, ast.unaryop, ast.operator,
)


@dataclass(frozen=True)
class Edit:
    kind: str
    function: str
    start: int
    end: int
    replacement: str
    parent: ast.AST
    field: str
    index: int | None
    intended: ast.AST
    # Why this place is not worth mutating, or None.
    region: str | None = None


@dataclass(frozen=True)
class Place:
    """What the ancestors of a node say about it."""

    scope: str = ""
    region: str | None = None
    decorator: bool = False
    # Within a condition or a returned value, where True and False decide something.
    literals: bool = False
    # An operand of a comparison, or a range() argument, slice bound or index.
    numbers: bool = False
    documented_return: bool = False


class Source:
    """Source text with its tree and tokens addressed by character offset."""

    def __init__(self, text: str):
        self.text = text
        self.tree = _parse(text)
        self.lines = io.StringIO(text).readlines()
        self.starts = [0]
        for line in self.lines:
            self.starts.append(self.starts[-1] + len(line))
        self.tokens = [
            (token.string, self.starts[token.start[0] - 1] + token.start[1])
            for token in tokenize.generate_tokens(io.StringIO(text).readline)
            if token.type in (tokenize.OP, tokenize.NAME)
        ]

    def offset(self, line: int, byte_column: int) -> int:
        # AST columns count UTF-8 bytes; offsets count characters.
        prefix = self.lines[line - 1].encode("utf-8")[:byte_column]
        return self.starts[line - 1] + len(prefix.decode("utf-8"))

    def span(self, node: ast.expr) -> tuple[int, int]:
        return (
            self.offset(node.lineno, node.col_offset),
            self.offset(node.end_lineno, node.end_col_offset),
        )

    def token_between(self, left: ast.expr, right: ast.expr, text: str) -> int:
        start, end = self.span(left)[1], self.span(right)[0]
        found = [at for string, at in self.tokens if string == text and start <= at < end]
        if len(found) != 1:
            raise ValueError("Mutation token is ambiguous.")
        return found[0]

    def position(self, offset: int) -> tuple[int, int]:
        line = bisect_right(self.starts, offset)
        return line, offset - self.starts[line - 1]

    def words_between(self, left: ast.expr, right: ast.expr) -> tuple[int, int]:
        """The span of a word operator such as ``not in``, ignoring any parentheses."""
        start, end = self.span(left)[1], self.span(right)[0]
        found = [
            (at, at + len(string)) for string, at in self.tokens
            if string in {"in", "is", "not"} and start <= at < end
        ]
        if not found:
            raise ValueError("Mutation token is ambiguous.")
        return found[0][0], found[-1][1]


def _comparisons(source: Source, node: ast.Compare, function: str) -> Iterator[Edit]:
    operands = [node.left, *node.comparators]
    for index, operator in enumerate(node.ops):
        if type(operator) in RELATIONS:
            kind, words, relation = RELATIONS[type(operator)]
            span = source.words_between(operands[index], operands[index + 1])
            yield Edit(kind, function, *span, words, node, "ops", index, relation())
            continue
        text, replacements = COMPARISONS[type(operator)]
        start = source.token_between(operands[index], operands[index + 1], text)
        for replacement in replacements:
            yield Edit(
                "comparison", function, start, start + len(text), COMPARISONS[replacement][0],
                node, "ops", index, replacement(),
            )


def _operand_removals(
    source: Source, parent: ast.AST, field: str, index: int | None, node: ast.BoolOp, function: str
) -> Iterator[Edit]:
    word = "and" if isinstance(node.op, ast.And) else "or"
    start, end = source.span(node)
    keywords = [
        source.token_between(left, right, word) for left, right in zip(node.values, node.values[1:])
    ]
    for removed in range(len(node.values)):
        rest = [value for i, value in enumerate(node.values) if i != removed]
        if removed == 0:
            after = keywords[0] + len(word)
            tail = source.text[after:end]
            cut = (start, after + len(tail) - len(tail.lstrip()))
        elif removed == len(node.values) - 1:
            head = source.text[start:keywords[-1]]
            cut = (start + len(head.rstrip()), end)
        else:
            cut = (keywords[removed - 1], keywords[removed])
        yield Edit(
            "boolean-operand-removal", function, *cut, "", parent, field, index,
            rest[0] if len(rest) == 1 else ast.BoolOp(node.op, rest),
        )


def _arithmetic(source: Source, node: ast.BinOp | ast.AugAssign, function: str) -> Iterator[Edit]:
    if type(node.op) not in ARITHMETIC:
        return
    text, other = ARITHMETIC[type(node.op)]
    left, right, suffix = (
        (node.left, node.right, "") if isinstance(node, ast.BinOp) else (node.target, node.value, "=")
    )
    start = source.token_between(left, right, text + suffix)
    yield Edit(
        "arithmetic", function, start, start + len(text + suffix),
        ARITHMETIC[other][0] + suffix, node, "op", None, other(),
    )


def _boolean_swap(source: Source, node: ast.BoolOp) -> tuple[str, ast.BoolOp]:
    """The same operands joined by the other operator, parenthesised to keep their grouping."""
    word, other, operator = (
        ("and", "or", ast.Or) if isinstance(node.op, ast.And) else ("or", "and", ast.And)
    )
    changes = [
        (source.token_between(left, right, word), len(word), other)
        for left, right in zip(node.values, node.values[1:])
    ]
    for value in node.values:
        if isinstance(value, ast.BoolOp):
            start, end = source.span(value)
            changes += [(start, 0, "("), (end, 0, ")")]
    position, end = source.span(node)
    pieces = []
    for at, length, text in sorted(changes):
        pieces += [source.text[position:at], text]
        position = at + length
    return f"({''.join(pieces)}{source.text[position:end]})", ast.BoolOp(operator(), node.values)


def _is_boolean(node: ast.expr) -> bool:
    if isinstance(node, ast.BoolOp):
        return all(_is_boolean(value) for value in node.values)
    return (
        isinstance(node, ast.Compare)
        or isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not)
        or isinstance(node, ast.Constant) and isinstance(node.value, bool)
        or isinstance(node, ast.Call) and isinstance(node.func, ast.Name) and node.func.id in PREDICATES
    )


def _expression_changes(
    source: Source, parent: ast.AST, field: str, node: ast.expr, place: Place
) -> Iterator[tuple[str, int, int, str, ast.expr]]:
    """Kind, span, new text and intended node for changes that replace one expression."""
    start, end = source.span(node)
    text = source.text[start:end]
    if isinstance(node, ast.BoolOp):
        yield ("boolean-operator", start, end, *_boolean_swap(source, node))
    inverted = isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.Not)
    if inverted or isinstance(node, ast.UnaryOp) and isinstance(node.op, ast.USub):
        rest = text[3 if inverted else 1:]
        cut = start + len(text) - len(rest.lstrip())
        yield ("not-removal" if inverted else "unary-minus-removal"), start, cut, "", node.operand
    if isinstance(node, ast.Constant) and isinstance(node.value, bool) and place.literals:
        yield "boolean-literal", start, end, str(not node.value), ast.Constant(not node.value)
    if type(getattr(node, "value", None)) is int and isinstance(node, ast.Constant) and place.numbers:
        for value in (node.value + 1, node.value - 1):
            constant = ast.Constant(abs(value))
            intended = constant if value >= 0 else ast.UnaryOp(ast.USub(), constant)
            yield "constant-boundary", start, end, str(value), intended
    negated = (f"not ({text})", ast.UnaryOp(ast.Not(), node))
    if field == "test" and isinstance(parent, (ast.If, ast.While, ast.IfExp)) and not inverted:
        yield ("condition-negation", start, end, *negated)
    if isinstance(parent, ast.Return):
        if _is_boolean(node) and not inverted:
            yield ("return-negation", start, end, *negated)
        if place.documented_return and not (isinstance(node, ast.Constant) and node.value is None):
            yield "return-none", start, end, "None", ast.Constant(None)


def _documents_return(node: ast.FunctionDef | ast.AsyncFunctionDef) -> bool:
    """Whether the signature, or else the docstring, promises a value other than None."""
    if node.returns is not None:
        return not re.search(r"\b(None|Optional|NoReturn|Never)\b", ast.unparse(node.returns))
    text = ast.get_docstring(node) or ""
    return bool(re.search(r"\breturns?\b(?!\s+``?None|\s+None)", text, re.IGNORECASE))


def _is_text(node: ast.expr) -> bool:
    return isinstance(node, ast.JoinedStr) or isinstance(node, ast.Constant) and isinstance(node.value, str)


def _call_region(node: ast.Call) -> str | None:
    called = ast.unparse(node.func)
    owner, _, method = called.rpartition(".")
    if called in {"warnings.warn", "warnings.warn_explicit", "warn"}:
        return "warnings"
    if method in LOG_METHODS and "log" in owner.lower():
        return "logging"
    return "string-formatting" if owner and method == "format" else None


def _region(node: ast.AST, field: str) -> str | None:
    """Places whose mutants say little about behaviour, by reason code."""
    if field in {"annotation", "returns"}:
        return "annotation"
    if isinstance(node, FUNCTIONS) and node.name in {"__repr__", "__str__"}:
        return "repr"
    if isinstance(node, ast.If):
        test = ast.unparse(node.test)
        if test in {"TYPE_CHECKING", "typing.TYPE_CHECKING"}:
            return "type-checking"
        return "main-guard" if test == "__name__ == '__main__'" else None
    if isinstance(node, ast.JoinedStr):
        return "string-formatting"
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Mod) and _is_text(node.left):
        return "string-formatting"
    return _call_region(node) if isinstance(node, ast.Call) else None


def _child_place(node: ast.AST, field: str, child: ast.AST, place: Place) -> Place:
    carried = isinstance(node, (ast.UnaryOp, ast.BinOp)) and place.numbers
    ranged = isinstance(node, ast.Call) and field == "args" and ast.unparse(node.func) == "range"
    bound = isinstance(node, ast.Slice) and field in {"lower", "upper"}
    indexed = isinstance(node, ast.Subscript) and field == "slice"
    decorator = place.decorator or field == "decorator_list"
    return replace(
        place,
        region=place.region or _region(child, field),
        decorator=decorator,
        literals=(
            place.literals
            or field == "test" and isinstance(node, (ast.If, ast.While, ast.IfExp))
            or isinstance(node, ast.Return)
        ),
        numbers=not decorator and (
            carried or ranged or bound or indexed or isinstance(node, ast.Compare)
        ),
    )


def edits(source: Source, unreachable: frozenset[str] = frozenset()) -> Iterator[Edit]:
    """Every candidate edit, including those in regions that will be skipped."""

    def of_node(node: ast.AST, name: str) -> Iterator[Edit]:
        if isinstance(node, ast.Compare):
            yield from _comparisons(source, node, name)
        elif isinstance(node, (ast.BinOp, ast.AugAssign)):
            yield from _arithmetic(source, node, name)

    def of_child(
        node: ast.AST, field: str, index: int | None, child: ast.expr, place: Place, name: str
    ) -> Iterator[Edit]:
        if isinstance(child, ast.BoolOp):
            yield from _operand_removals(source, node, field, index, child, name)
        for kind, start, end, text, intended in _expression_changes(source, node, field, child, place):
            yield Edit(kind, name, start, end, text, node, field, index, intended)

    def visit(node: ast.AST, place: Place) -> Iterator[Edit]:
        if isinstance(node, DEFINITIONS):
            hidden = not place.scope and node.name in unreachable
            place = Place(
                scope=f"{place.scope}.{node.name}" if place.scope else node.name,
                region=place.region or ("excluded-code" if hidden else None),
                documented_return=isinstance(node, FUNCTIONS) and _documents_return(node),
            )
        name = place.scope or "<module>"
        for edit in of_node(node, name):
            yield replace(edit, region=place.region)
        for field, value in ast.iter_fields(node):
            children = enumerate(value) if isinstance(value, list) else [(None, value)]
            for index, child in children:
                if not isinstance(child, ast.AST):
                    continue
                inner = _child_place(node, field, child, place)
                if isinstance(child, ast.expr):
                    for edit in of_child(node, field, index, child, inner, name):
                        yield replace(edit, region=inner.region)
                yield from visit(child, inner)

    yield from visit(source.tree, Place())


def _swap(edit: Edit, value: ast.AST) -> ast.AST:
    """Put ``value`` where the edit applies and return what was there."""
    current = getattr(edit.parent, edit.field)
    if edit.index is None:
        setattr(edit.parent, edit.field, value)
        return current
    previous = current[edit.index]
    current[edit.index] = value
    return previous


def _constant(value: object) -> object:
    if isinstance(value, CodeType):
        return _instructions(value)
    if isinstance(value, tuple):
        return tuple(_constant(item) for item in value)
    if isinstance(value, frozenset):
        return ("frozenset", *sorted(repr(item) for item in value))
    return type(value).__name__, repr(value)


def _instructions(code: CodeType) -> tuple:
    """Everything that decides what compiled code does, and nothing about line numbers."""
    return (
        code.co_name, code.co_code, code.co_exceptiontable, code.co_flags, code.co_stacksize,
        code.co_argcount, code.co_posonlyargcount, code.co_kwonlyargcount,
        code.co_names, code.co_varnames, code.co_freevars, code.co_cellvars,
        tuple(_constant(value) for value in code.co_consts),
    )


def bytecode_hash(tree: ast.Module) -> str:
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        code = compile(tree, "<target>", "exec", dont_inherit=True, optimize=0)
    return hashlib.sha256(repr(_instructions(code)).encode()).hexdigest()


def mutate(source: Source, edit: Edit) -> tuple[str, str | None, ast.Module | None]:
    """The mutated text, why it must be rejected (None if exactly as intended) and its tree."""
    mutated = source.text[:edit.start] + edit.replacement + source.text[edit.end:]
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            tree = _parse(mutated)
    except ValueError:
        return mutated, "does not parse", None
    # Text outside the edited top-level statement is unchanged, so only that one is compared.
    body = source.tree.body
    index = next(i for i, node in enumerate(body) if source.span(node)[1] >= edit.end)
    if len(tree.body) != len(body):
        return mutated, "changes other syntax", None
    previous = _swap(edit, edit.intended)
    try:
        same = ast.dump(body[index]) == ast.dump(tree.body[index])
    finally:
        _swap(edit, previous)
    return mutated, None if same else "changes other syntax", tree


def _describe(source: Source, edit: Edit) -> dict:
    line, column = source.position(edit.start)
    return {
        "kind": edit.kind,
        "function": edit.function,
        "line": line,
        "column": column,
        "sourceLine": source.lines[line - 1].strip(),
        "original": source.text[edit.start:edit.end],
        "replacement": edit.replacement,
    }


def unreachable_names(text: str, included: list[str], excluded: list[str]) -> frozenset[str]:
    """Private top-level definitions that only modules excluded from mutation refer to."""
    found = set()
    for node in ast.parse(text).body:
        if not isinstance(node, DEFINITIONS) or not node.name.startswith("_") or node.name.endswith("__"):
            continue
        word = re.compile(rf"\b{re.escape(node.name)}\b")
        rest = text.replace(ast.get_source_segment(text, node) or "", "", 1)
        if not any(map(word.search, [rest, *included])) and any(map(word.search, excluded)):
            found.add(node.name)
    return frozenset(found)


def enumerate_mutations(text: str, unreachable: frozenset[str] = frozenset()) -> dict:
    """Candidates in a fixed order, and every rejected edit with its reason code."""
    source = Source(text)
    original = bytecode_hash(source.tree)
    texts, compiled = {hashlib.sha256(text.encode()).hexdigest()}, set()
    candidates, rejected = [], []
    described = [(_describe(source, edit), edit) for edit in edits(source, unreachable)]
    described.sort(key=lambda pair: tuple(
        pair[0][key] for key in ("line", "column", "kind", "replacement", "original")
    ))
    for item, edit in described:
        if edit.region is not None:
            rejected.append({**item, "reason": f"region:{edit.region}"})
            continue
        mutated, reason, tree = mutate(source, edit)
        digest = hashlib.sha256(mutated.encode()).hexdigest()
        if reason is None and digest in texts:
            reason = "duplicate"
        if reason is None:
            code = bytecode_hash(tree)
            if code == original:
                reason = "bytecode:original"
            elif code in compiled:
                reason = "bytecode:duplicate"
            compiled.add(code)
        if reason is not None:
            rejected.append({**item, "reason": reason})
            continue
        texts.add(digest)
        candidates.append({**item, "mutatedHash": digest})
    return {"candidates": candidates, "rejected": rejected}


def apply_mutation(text: str, wanted: dict, name: str) -> dict:
    source = Source(text)
    for edit in edits(source):
        if _describe(source, edit) != wanted:
            continue
        mutated, reason, _ = mutate(source, edit)
        if reason is not None:
            break
        return {
            "mutated": mutated,
            "diff": "".join(difflib.unified_diff(
                text.splitlines(keepends=True), mutated.splitlines(keepends=True),
                fromfile=f"a/{name}", tofile=f"b/{name}",
            )),
        }
    raise ValueError("No such valid mutation.")


def prompt_context(text: str, function: str, tests: list[str]) -> dict:
    """The enclosing top-level definition and the existing tests that mention it."""
    name = function.split(".")[0]
    definition = next(
        (node for node in ast.parse(text).body if isinstance(node, DEFINITIONS) and node.name == name),
        None,
    )
    mentions = re.compile(rf"\b{re.escape(name)}\b")
    related = []
    for test in tests:
        for node in ast.parse(test).body:
            segment = ast.get_source_segment(test, node) if isinstance(node, DEFINITIONS) else None
            if segment and mentions.search(segment):
                related.append(segment)
    return {
        "definition": (ast.get_source_segment(text, definition) if definition else text)[:MAX_CONTEXT],
        "tests": "\n\n\n".join(related)[:MAX_CONTEXT],
    }


def _defined_names(text: str) -> set[str]:
    """Public names a module defines itself, never the modules it merely imports."""
    names = set()
    for node in ast.parse(text).body:
        if isinstance(node, DEFINITIONS):
            names.add(node.name)
        elif isinstance(node, ast.Assign):
            names.update(target.id for target in node.targets if isinstance(target, ast.Name))
    return {name for name in names if not name.startswith("_")}


def _imported_names(statements: list[ast.stmt], module: str, defined: set[str]) -> set[str]:
    names: set[str] = set()
    for statement in statements:
        if isinstance(statement, ast.Import):
            allowed = {"pytest"}
        elif isinstance(statement, ast.ImportFrom) and statement.level == 0:
            allowed = {module: defined, "pytest": PYTEST_NAMES}.get(statement.module, set())
        else:
            raise ValueError("Unsupported import.")
        if any(alias.asname or alias.name not in allowed for alias in statement.names):
            raise ValueError("Unsupported import.")
        names.update(alias.name for alias in statement.names)
    return names


def _is_raises(node: ast.expr, imported: set[str]) -> bool:
    if not isinstance(node, ast.Call) or len(node.args) != 1 or not isinstance(node.args[0], ast.Name):
        return False
    return (
        ast.unparse(node.func) in {"raises", "pytest.raises"}
        and node.args[0].id in EXCEPTIONS | imported
        and all(item.arg == "match" and isinstance(item.value, ast.Constant) for item in node.keywords)
    )


def _check_node(node: ast.AST, imported: set[str]) -> None:
    if not isinstance(node, TEST_SYNTAX):
        raise ValueError("Unsupported test syntax.")
    if isinstance(node, ast.With) and not (
        len(node.items) == 1
        and node.items[0].optional_vars is None
        and _is_raises(node.items[0].context_expr, imported)
        and len(node.body) == 1
        and isinstance(node.body[0], (ast.Expr, ast.Assign))
    ):
        raise ValueError("Only single-statement raises blocks are supported.")
    if isinstance(node, ast.Attribute) and (
        node.attr.startswith("_")
        or not isinstance(node.ctx, ast.Load)
        or isinstance(node.value, ast.Name) and node.value.id == "pytest" and node.attr not in PYTEST_NAMES
    ):
        raise ValueError("Unsupported attribute.")
    if isinstance(node, ast.Subscript) and not isinstance(node.ctx, ast.Load):
        raise ValueError("Item assignment is not supported.")
    if isinstance(node, ast.Name) and (
        node.id.startswith("__")
        or isinstance(node.ctx, ast.Store) and node.id in imported | BUILTINS | EXCEPTIONS
    ):
        raise ValueError("Unsupported name.")
    if isinstance(node, ast.Call) and not isinstance(node.func, ast.Attribute) and not (
        isinstance(node.func, ast.Name) and node.func.id in imported | BUILTINS | EXCEPTIONS
    ):
        raise ValueError("Unsupported call.")


def _test_assertions(function: ast.FunctionDef, imported: set[str]) -> list[list[int]]:
    """Line ranges of the assertions in one plain, undecorated test function."""
    if (
        not function.name.startswith("test_")
        or function.decorator_list
        or function.type_params
        or function.returns is not None
        or not _plain_arguments(function.args, [])
    ):
        raise ValueError("Unsupported test declaration.")
    body = _without_docstring(function.body)
    nodes = [node for statement in body for node in ast.walk(statement)]
    for node in nodes:
        _check_node(node, imported)
    blocks = [node for node in nodes if isinstance(node, ast.With)]
    expected = {id(block.body[0]) for block in blocks}
    if any(isinstance(node, ast.Expr) and id(node) not in expected for node in nodes):
        raise ValueError("Bare expressions are not supported.")
    asserts = [node for node in nodes if isinstance(node, ast.Assert)]
    if not blocks and not asserts or any(
        not any(isinstance(part, ast.Name) for part in ast.walk(node.test)) for node in asserts
    ):
        raise ValueError("Every test needs assertions about computed values.")
    return [[node.lineno, node.end_lineno] for node in (*asserts, *blocks)]


def validate_generated(text: str, module: str, module_source: str) -> dict:
    """Accept plain test functions that only build values, call the target and assert."""
    body = _without_docstring(_parse(text, bounded=True).body)
    functions = [node for node in body if isinstance(node, ast.FunctionDef)]
    imported = _imported_names(
        body[:len(body) - len(functions)], module, _defined_names(module_source)
    )
    names = [function.name for function in functions]
    if not functions or len(set(names)) != len(names) or not imported - PYTEST_NAMES - {"pytest"}:
        raise ValueError("Distinct tests of the target module are required.")
    return {
        "testNames": names,
        "assertions": [item for function in functions for item in _test_assertions(function, imported)],
    }


class PerTestTimeout(BaseException):
    """Not an Exception, so target code cannot easily swallow it."""


def _target_plugin(result: dict, timeout_ms: int, doctest_scope: frozenset[Path] = frozenset()):
    import pytest

    class TargetPlugin:
        def pytest_collection_modifyitems(self, config, items):
            # --doctest-modules collects docstrings of every selected file, test files included.
            # Only the declared modules' doctests belong to the suite; the rest are recorded.
            outside = [
                item for item in items
                if isinstance(item, pytest.DoctestItem) and item.path.resolve() not in doctest_scope
            ]
            if outside:
                config.hook.pytest_deselected(items=outside)
                items[:] = [item for item in items if item not in outside]
            result["doctestsOutsideScope"] = sorted(item.nodeid for item in outside)

        @pytest.hookimpl(hookwrapper=True)
        def pytest_runtest_call(self, item):
            def expire(signum, frame):
                # Recorded separately: doctest reports any exception as an ordinary failure.
                result["timeouts"].append(item.nodeid)
                item.session.shouldstop = "per-test timeout"
                raise PerTestTimeout(f"Test exceeded {timeout_ms} ms.")

            previous = signal.signal(signal.SIGALRM, expire)
            signal.setitimer(signal.ITIMER_REAL, timeout_ms / 1000)
            try:
                yield
            finally:
                signal.setitimer(signal.ITIMER_REAL, 0)
                signal.signal(signal.SIGALRM, previous)

        @pytest.hookimpl(tryfirst=True)
        def pytest_runtest_makereport(self, item, call):
            if call.excinfo is not None:
                own = [entry.lineno for entry in call.excinfo.traceback if Path(str(entry.path)) == item.path]
                if own:
                    result["testLines"][item.nodeid] = own[-1] + 1

    return TargetPlugin()


def _imports(package: str, root: Path) -> tuple[dict[str, str], bool]:
    """Where the package under test was really imported from, and whether that is the copy."""
    found, inside = {}, True
    for name, module in sorted(sys.modules.items()):
        if name != package and not name.startswith(f"{package}."):
            continue
        path = Path(getattr(module, "__file__", None) or "/unknown").resolve()
        if path.is_relative_to(root):
            found[name] = str(path.relative_to(root))
        else:
            found[name], inside = str(path), False
    return found, inside and bool(found)


def _exit_with_parent() -> None:
    """Stop when NightProof is killed, so a resumed run never competes with an orphan."""
    parent = os.getppid()

    def watch() -> None:
        while os.getppid() == parent:
            time.sleep(0.25)
        os._exit(4)

    threading.Thread(target=watch, daemon=True).start()


def _is_confined(root: Path) -> bool:
    """The experiment sandbox denies listing the directory that holds the copy."""
    try:
        os.listdir(root.parent)
    except PermissionError:
        return True
    return False


def run_target_pytest(args: argparse.Namespace) -> int:
    """Run selected files of a disposable target copy, whose root is the working directory."""
    root = Path.cwd().resolve()
    destination = root / REPORT_NAME
    import_root = (root / args.import_root).resolve()
    selections = args.selections[1:]
    if args.confined and not _is_confined(root):
        raise ValueError("The experiment sandbox is not active.")
    if destination.exists() or args.timeout_ms < 1 or not import_root.is_relative_to(root):
        raise ValueError("A fresh isolated directory and a timeout are required.")
    if (
        os.environ.get("PYTEST_DISABLE_PLUGIN_AUTOLOAD") != "1"
        or os.environ.get("PYTEST_ADDOPTS")
        or os.environ.get("PYTEST_PLUGINS")
    ):
        raise ValueError("Ambient pytest configuration is not supported.")
    if args.selections[:1] != ["--"] or not selections or not all(
        SELECTION.fullmatch(item) and (root / item.split("::")[0]).is_file() for item in selections
    ):
        raise ValueError("Explicit test files or node IDs are required.")
    doctest_scope = frozenset((root / item).resolve() for item in args.doctest_path)
    if args.doctest_modules != bool(doctest_scope) or not set(args.doctest_path) <= set(selections):
        raise ValueError("Doctests need an explicit scope of selected module files.")

    import pytest

    _exit_with_parent()
    sys.path.insert(0, str(import_root))
    result = {**empty_result(), "timeouts": [], "testLines": {}, "doctestsOutsideScope": []}
    options = ["--doctest-modules"] if args.doctest_modules else []
    options += [f"--deselect={item}" for item in args.deselect]
    options += [item for name in args.plugin for item in ("-p", name)]
    result["exitCode"] = int(pytest.main(
        [
            f"--rootdir={root}", f"--confcutdir={root}", "-p", "no:cacheprovider",
            "-q", "--tb=short", "--show-capture=no", *options, *selections,
        ],
        plugins=[
            evidence_plugin(result, root), _target_plugin(result, args.timeout_ms, doctest_scope),
        ],
    ))
    result["imports"], result["importsInsideCopy"] = _imports(args.package, root)
    _atomic_json(destination, result)
    return result["exitCode"]


def _request(command: str) -> dict:
    payload = json.load(sys.stdin)
    if command == "enumerate":
        return enumerate_mutations(payload["source"], unreachable_names(
            payload["source"], payload.get("included", []), payload.get("excluded", []),
        ))
    if command == "apply":
        return apply_mutation(payload["source"], payload["mutation"], payload["file"])
    if command == "context":
        return prompt_context(payload["source"], payload["function"], payload["tests"])
    return validate_generated(payload["testSource"], payload["module"], payload["source"])


def main(argv: list[str] | None = None) -> int:
    try:
        if sys.version_info[:2] != (3, 12):
            raise ValueError("Python 3.12 is required.")
        parser = _ArgumentParser(description=__doc__)
        commands = parser.add_subparsers(dest="command", required=True)
        for name in ("enumerate", "apply", "context", "validate"):
            commands.add_parser(name)
        test_parser = commands.add_parser("pytest")
        test_parser.add_argument("--package", required=True)
        test_parser.add_argument("--import-root", required=True)
        test_parser.add_argument("--timeout-ms", type=int, required=True)
        test_parser.add_argument("--doctest-modules", action="store_true")
        test_parser.add_argument("--doctest-path", action="append", default=[])
        test_parser.add_argument("--confined", action="store_true")
        test_parser.add_argument("--deselect", action="append", default=[])
        test_parser.add_argument("--plugin", action="append", default=[])
        test_parser.add_argument("selections", nargs=argparse.REMAINDER)
        args = parser.parse_args(argv)
        if args.command == "pytest":
            return run_target_pytest(args)
        # Base64 keeps log redaction in the parent from altering source text such as `token = x`.
        print(base64.b64encode(json.dumps(_request(args.command)).encode()).decode())
        return 0
    except Exception:
        print(json.dumps({"error": ERROR_MESSAGE}))
        return 2


if __name__ == "__main__":
    sys.exit(main())
