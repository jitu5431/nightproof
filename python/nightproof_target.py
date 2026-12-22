"""Python 3.12 adapter for pinned targets: mutations, prompt context, test validation, pytest.

Mutations are located by AST position and applied as text edits, so formatting and comments
survive. An edit is accepted only if the result parses to exactly the intended tree.
Target source is never executed here, except by the ``pytest`` command.
"""

from __future__ import annotations

import argparse
import ast
import base64
from collections.abc import Iterator
from dataclasses import dataclass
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
        line = next(i for i, start in enumerate(self.starts[1:], 1) if offset < start)
        return line, offset - self.starts[line - 1]


def _comparisons(source: Source, node: ast.Compare, function: str) -> Iterator[Edit]:
    operands = [node.left, *node.comparators]
    for index, operator in enumerate(node.ops):
        if type(operator) not in COMPARISONS:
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


def edits(source: Source) -> Iterator[Edit]:
    def visit(node: ast.AST, scope: str) -> Iterator[Edit]:
        if isinstance(node, DEFINITIONS):
            scope = f"{scope}.{node.name}" if scope else node.name
        name = scope or "<module>"
        if isinstance(node, ast.Compare):
            yield from _comparisons(source, node, name)
        for field, value in ast.iter_fields(node):
            children = enumerate(value) if isinstance(value, list) else [(None, value)]
            for index, child in children:
                if isinstance(child, ast.BoolOp):
                    yield from _operand_removals(source, node, field, index, child, name)
                if isinstance(child, ast.AST):
                    yield from visit(child, scope)

    yield from visit(source.tree, "")


def _swap(edit: Edit, value: ast.AST) -> ast.AST:
    """Put ``value`` where the edit applies and return what was there."""
    current = getattr(edit.parent, edit.field)
    if edit.index is None:
        setattr(edit.parent, edit.field, value)
        return current
    previous = current[edit.index]
    current[edit.index] = value
    return previous


def mutate(source: Source, edit: Edit) -> tuple[str, str | None]:
    """The mutated text and why it must be rejected, or None when it is exactly as intended."""
    mutated = source.text[:edit.start] + edit.replacement + source.text[edit.end:]
    try:
        actual = ast.dump(_parse(mutated))
    except ValueError:
        return mutated, "does not parse"
    previous = _swap(edit, edit.intended)
    try:
        return mutated, None if ast.dump(source.tree) == actual else "changes other syntax"
    finally:
        _swap(edit, previous)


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


def enumerate_mutations(text: str) -> dict:
    source = Source(text)
    seen = {hashlib.sha256(text.encode()).hexdigest()}
    candidates, rejected = [], []
    for edit in edits(source):
        mutated, reason = mutate(source, edit)
        digest = hashlib.sha256(mutated.encode()).hexdigest()
        if reason is None and digest in seen:
            reason = "duplicate"
        if reason is not None:
            rejected.append({**_describe(source, edit), "reason": reason})
            continue
        seen.add(digest)
        candidates.append({**_describe(source, edit), "mutatedHash": digest})
    candidates.sort(key=lambda item: (item["line"], item["column"], item["kind"], item["replacement"]))
    return {"candidates": candidates, "rejected": rejected}


def apply_mutation(text: str, wanted: dict, name: str) -> dict:
    source = Source(text)
    for edit in edits(source):
        if _describe(source, edit) != wanted:
            continue
        mutated, reason = mutate(source, edit)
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


def _target_plugin(result: dict, timeout_ms: int):
    import pytest

    class TargetPlugin:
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


def run_target_pytest(args: argparse.Namespace) -> int:
    """Run selected files of a disposable target copy, whose root is the working directory."""
    root = Path.cwd().resolve()
    destination = root / REPORT_NAME
    import_root = (root / args.import_root).resolve()
    selections = args.selections[1:]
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

    import pytest

    _exit_with_parent()
    sys.path.insert(0, str(import_root))
    result = {**empty_result(), "timeouts": [], "testLines": {}}
    options = ["--doctest-modules"] if args.doctest_modules else []
    options += [f"--deselect={item}" for item in args.deselect]
    options += [item for name in args.plugin for item in ("-p", name)]
    result["exitCode"] = int(pytest.main(
        [
            f"--rootdir={root}", f"--confcutdir={root}", "-p", "no:cacheprovider",
            "-q", "--tb=short", "--show-capture=no", *options, *selections,
        ],
        plugins=[evidence_plugin(result, root), _target_plugin(result, args.timeout_ms)],
    ))
    result["imports"], result["importsInsideCopy"] = _imports(args.package, root)
    _atomic_json(destination, result)
    return result["exitCode"]


def _request(command: str) -> dict:
    payload = json.load(sys.stdin)
    if command == "enumerate":
        return enumerate_mutations(payload["source"])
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
