"""Python 3.12-only, narrowly scoped AST and pytest adapter for NightProof.

Mutation lines are one-based and columns zero-based. Validation never executes candidate source.
Only the ``pytest`` command imports pytest; other commands use the stdlib.
"""

from __future__ import annotations

import argparse
import ast
import codecs
import copy
import difflib
import io
import json
import os
from pathlib import Path
import sys
import tempfile
import tokenize


MAX_TEST_BYTES = 8192
REPORT_NAME = "report.json"
ERROR_MESSAGE = "NightProof driver rejected the request."


def _parse(source: str, *, bounded: bool = False) -> ast.Module:
    if not isinstance(source, str):
        raise ValueError("Source must be text.")
    try:
        encoded = source.encode("utf-8")
        if bounded and len(encoded) > MAX_TEST_BYTES:
            raise ValueError("Test source is too large.")
        # Files are written as UTF-8. Reject cookies that would reinterpret bytes
        # at import time (notably unicode_escape turning comments into code).
        encoding, _ = tokenize.detect_encoding(io.BytesIO(encoded).readline)
        if codecs.lookup(encoding).name not in {"utf-8", "utf-8-sig"}:
            raise ValueError("Source encoding must be UTF-8.")
        return ast.parse(source)
    except (SyntaxError, UnicodeError, LookupError, RecursionError) as exc:
        raise ValueError("Invalid Python source.") from exc


def _is_docstring(node: ast.AST) -> bool:
    return (
        isinstance(node, ast.Expr)
        and isinstance(node.value, ast.Constant)
        and isinstance(node.value.value, str)
    )


def _without_docstring(body: list[ast.stmt]) -> list[ast.stmt]:
    return body[1:] if body and _is_docstring(body[0]) else body


def _plain_arguments(args: ast.arguments, names: list[str]) -> bool:
    return (
        not args.posonlyargs
        and [arg.arg for arg in args.args] == names
        and args.vararg is None
        and not args.kwonlyargs
        and not args.kw_defaults
        and args.kwarg is None
        and not args.defaults
    )


def _name(node: ast.AST | None, name: str) -> bool:
    return isinstance(node, ast.Name) and node.id == name


def _integer_18(node: ast.AST) -> bool:
    return isinstance(node, ast.Constant) and type(node.value) is int and node.value == 18


def plan_source(source: str) -> dict[str, str | int]:
    """Replace one approved token; return a one-based line and zero-based column."""
    tree = _parse(source)
    body = _without_docstring(tree.body)
    if len(body) != 1 or not isinstance(body[0], ast.FunctionDef):
        raise ValueError("Source does not match the supported fixture.")
    function = body[0]
    if (
        function.name != "is_eligible"
        or function.decorator_list
        or function.type_params
        or not _plain_arguments(function.args, ["age"])
        or function.args.args[0].annotation is not None
        and not _name(function.args.args[0].annotation, "int")
        or function.returns is not None
        and not _name(function.returns, "bool")
        or len(function.body) != 2
        or not _is_docstring(function.body[0])
        or not isinstance(function.body[1], ast.Return)
    ):
        raise ValueError("Source does not match the supported fixture.")
    comparison = function.body[1].value
    if not (
        isinstance(comparison, ast.Compare)
        and _name(comparison.left, "age")
        and len(comparison.ops) == 1
        and isinstance(comparison.ops[0], ast.GtE)
        and len(comparison.comparators) == 1
        and _integer_18(comparison.comparators[0])
    ):
        raise ValueError("Source does not contain the intended comparison.")

    # AST columns count UTF-8 bytes, whereas tokenize columns count characters.
    lines = io.StringIO(source).readlines()
    def character_column(line: int, byte_column: int) -> int:
        return len(lines[line - 1].encode("utf-8")[:byte_column].decode("utf-8"))

    start = (comparison.lineno, character_column(comparison.lineno, comparison.col_offset))
    end = (comparison.end_lineno, character_column(comparison.end_lineno, comparison.end_col_offset))
    try:
        operators = [
            token for token in tokenize.generate_tokens(io.StringIO(source).readline)
            if token.type == tokenize.OP and token.string == ">="
            and start <= token.start and token.end <= end
        ]
    except (tokenize.TokenError, IndentationError) as exc:
        raise ValueError("Invalid source tokens.") from exc
    if len(operators) != 1:
        raise ValueError("Mutation token is ambiguous.")
    token = operators[0]
    offset = sum(len(line) for line in lines[:token.start[0] - 1]) + token.start[1]
    if source[offset:offset + 2] != ">=":
        raise ValueError("Mutation source mismatch.")
    mutated = source[:offset] + ">" + source[offset + 2:]
    expected = copy.deepcopy(tree)
    expected_function = _without_docstring(expected.body)[0]
    expected_function.body[1].value.ops[0] = ast.Gt()
    if ast.dump(_parse(mutated), include_attributes=False) != ast.dump(expected, include_attributes=False):
        raise ValueError("Mutation changed unexpected syntax.")
    return {
        "original": source,
        "mutated": mutated,
        "line": token.start[0],
        "column": token.start[1],
        "diff": "".join(difflib.unified_diff(
            source.splitlines(keepends=True), mutated.splitlines(keepends=True),
            fromfile="a/eligibility.py", tofile="b/eligibility.py",
        )),
    }


def validate_test(source: str) -> dict[str, str | int]:
    """Accept only a non-disabled, side-effect-free boundary assertion grammar."""
    tree = _parse(source, bounded=True)
    body = _without_docstring(tree.body)
    if len(body) != 2:
        raise ValueError("Unsupported test module.")
    imported, function = body
    if not (
        isinstance(imported, ast.ImportFrom)
        and imported.module == "eligibility"
        and imported.level == 0
        and len(imported.names) == 1
        and imported.names[0].name == "is_eligible"
        and imported.names[0].asname is None
        and isinstance(function, ast.FunctionDef)
        and function.name.startswith("test_")
        and function.name.isidentifier()
        and not function.decorator_list
        and not function.type_params
        and function.returns is None
        and _plain_arguments(function.args, [])
    ):
        raise ValueError("Unsupported test declaration.")
    statements = _without_docstring(function.body)
    if len(statements) != 1 or not isinstance(statements[0], ast.Assert):
        raise ValueError("Unsupported test body.")
    assertion = statements[0]
    if assertion.msg is not None:
        raise ValueError("Assertion messages are not supported.")
    expression = assertion.test
    if isinstance(expression, ast.Compare):
        if not (
            len(expression.ops) == 1
            and isinstance(expression.ops[0], (ast.Is, ast.Eq))
            and len(expression.comparators) == 1
            and isinstance(expression.comparators[0], ast.Constant)
            and expression.comparators[0].value is True
        ):
            raise ValueError("Unsupported boundary assertion.")
        expression = expression.left
    if not (
        isinstance(expression, ast.Call)
        and _name(expression.func, "is_eligible")
        and len(expression.args) == 1
        and _integer_18(expression.args[0])
        and not expression.keywords
    ):
        raise ValueError("Unsupported boundary assertion.")
    return {
        "testName": function.name,
        "assertionLine": assertion.lineno,
        "testId": f"test_generated_boundary.py::{function.name}",
    }


def _atomic_json(path: Path, value: dict) -> None:
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(
            mode="w", encoding="utf-8", dir=path.parent,
            prefix=f".{path.name}.", suffix=".tmp", delete=False,
        ) as output:
            temporary = Path(output.name)
            json.dump(value, output, ensure_ascii=True, allow_nan=False)
            output.write("\n")
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def empty_result() -> dict:
    return {
        "exitCode": 2, "collected": 0, "nodeIds": [],
        "collectionErrors": [], "reports": [],
    }


def evidence_plugin(result: dict, root: Path):
    """A pytest plugin that records collection and per-phase outcomes into ``result``."""
    import pytest

    class EvidencePlugin:
        def pytest_collection_finish(self, session):
            result["nodeIds"] = [item.nodeid for item in session.items]
            result["collected"] = len(session.items)

        def pytest_collectreport(self, report):
            if report.failed:
                result["collectionErrors"].append(str(report.longrepr))

        @pytest.hookimpl(hookwrapper=True)
        def pytest_runtest_makereport(self, item, call):
            outcome = yield
            phase_report = outcome.get_result()
            path, line = phase_report.location[:2]
            exception_type = exception_message = None
            if call.excinfo is not None:
                exception_type = call.excinfo.type.__name__
                exception_message = str(call.excinfo.value)
                frames = list(call.excinfo.traceback)
                relevant = [frame for frame in frames if Path(str(frame.path)).resolve().is_relative_to(root)]
                if relevant or frames:
                    frame = (relevant or frames)[-1]
                    frame_path = Path(str(frame.path)).resolve()
                    path = str(frame_path.relative_to(root)) if frame_path.is_relative_to(root) else str(frame_path)
                    line = frame.lineno
            result["reports"].append({
                "nodeId": phase_report.nodeid,
                "phase": phase_report.when,
                "outcome": phase_report.outcome,
                "exceptionType": exception_type,
                "exceptionMessage": exception_message,
                "path": str(path),
                "line": line + 1 if line is not None else None,
            })

    return EvidencePlugin()


def run_pytest(selections: list[str]) -> int:
    """Run selected copied files in the working directory and atomically persist evidence.

    The caller isolates a run by choosing the working directory. No argument can name
    the evidence location, and an existing report is never overwritten.
    """
    root = Path.cwd().resolve()
    destination = root / REPORT_NAME
    if destination.exists():
        raise ValueError("A fresh isolated directory is required.")
    if not selections or os.environ.get("PYTEST_DISABLE_PLUGIN_AUTOLOAD") != "1":
        raise ValueError("Explicit test selection and disabled plugin autoload are required.")
    if os.environ.get("PYTEST_ADDOPTS") or os.environ.get("PYTEST_PLUGINS"):
        raise ValueError("Ambient pytest configuration is not supported.")
    for selection in selections:
        filename, *nodes = selection.split("::")
        if (
            not filename.startswith("test_") or not filename.endswith(".py")
            or "/" in filename or "\\" in filename or "\x00" in selection
            or any(not node or "/" in node or "\\" in node for node in nodes)
            or not (root / filename).is_file()
            or (root / filename).resolve().parent != root
        ):
            raise ValueError("Only explicit isolated test files or node IDs are supported.")

    import pytest

    result = empty_result()
    result["exitCode"] = int(pytest.main([
        "-c", "/dev/null", f"--confcutdir={root}",
        "-p", "no:cacheprovider", "--assert=plain", "-q", *selections,
    ], plugins=[evidence_plugin(result, root)]))
    _atomic_json(destination, result)
    return result["exitCode"]


class _ArgumentParser(argparse.ArgumentParser):
    def error(self, message):
        raise ValueError("Invalid command arguments.")


def main(argv: list[str] | None = None) -> int:
    try:
        if sys.version_info[:2] != (3, 12):
            raise ValueError("Python 3.12 is required.")
        parser = _ArgumentParser(description=__doc__)
        commands = parser.add_subparsers(dest="command", required=True)
        commands.add_parser("plan")
        commands.add_parser("validate")
        test_parser = commands.add_parser("pytest")
        test_parser.add_argument("selections", nargs=argparse.REMAINDER)
        args = parser.parse_args(argv)
        if args.command == "pytest":
            if not args.selections or args.selections[0] != "--":
                raise ValueError("Explicit test selection separator is required.")
            return run_pytest(args.selections[1:])
        payload = json.load(sys.stdin)
        field = "source" if args.command == "plan" else "testSource"
        if not isinstance(payload, dict) or set(payload) != {field}:
            raise ValueError("Invalid request object.")
        result = plan_source(payload[field]) if args.command == "plan" else validate_test(payload[field])
        print(json.dumps(result, ensure_ascii=True, allow_nan=False))
        return 0
    except Exception:
        print(json.dumps({"error": ERROR_MESSAGE}))
        return 2


if __name__ == "__main__":
    sys.exit(main())
