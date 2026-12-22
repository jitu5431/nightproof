"""Deterministic fixtures exercise the target adapter; no test generation occurs here."""

from __future__ import annotations

import ast
import base64
import hashlib
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import time

import pytest


ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))
import nightproof_target as target  # noqa: E402

DRIVER = ROOT / "python" / "nightproof_target.py"
MODULE = '''"""Fixture module."""
import os

LIMIT = 3
_hidden = 1


class Box:
    """Holds a value."""

    def __init__(self, size):
        if size >= LIMIT:
            raise ValueError("too big")
        self.size = size


def within(low, x, high):
    """
    >>> within(1, 2, 3)
    True
    """
    return low <= x < high


def pick(a, b, c):
    return a and b and c or None
'''
VALID = """import pytest
from pkg.box import Box, within


def test_boundary():
    values = [x for x in range(3)]
    for value in values:
        assert within(0, value, 3)
    assert Box(2).size == 2
    with pytest.raises(ValueError, match="big"):
        Box(3)
"""


def safe_environment(**extra):
    environment = {
        "PATH": "/usr/bin:/bin",
        "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
        **extra,
    }
    # Set by coverage.py only while measuring, so driver subprocesses are counted too.
    if "COVERAGE_PROCESS_CONFIG" in os.environ:
        environment["COVERAGE_PROCESS_CONFIG"] = os.environ["COVERAGE_PROCESS_CONFIG"]
    return environment


def invoke(*arguments, cwd, payload=None, environment=None):
    return subprocess.run(
        [sys.executable, str(DRIVER), *arguments],
        input=json.dumps(payload) if payload is not None else None,
        text=True, capture_output=True, cwd=cwd,
        env=environment or safe_environment(), timeout=30,
    )


def mutations(source):
    return target.enumerate_mutations(source)["candidates"]


def apply(source, candidate):
    wanted = {key: value for key, value in candidate.items() if key != "mutatedHash"}
    return target.apply_mutation(source, wanted, "pkg/box.py")


# ---- mutations ----

@pytest.mark.parametrize("operator,replacements", [
    ("<", {"<=", ">="}), ("<=", {"<", ">"}), (">", {">=", "<="}), (">=", {">", "<"}),
    ("==", {"!="}), ("!=", {"=="}),
])
def test_every_comparison_operator_is_replaced_at_its_exact_position(operator, replacements):
    source = f"def f(a, b):\n    return a {operator} b\n"
    found = mutations(source)
    assert {item["replacement"] for item in found} == replacements
    for item in found:
        assert (item["line"], item["column"], item["original"]) == (2, 13, operator)
        assert (item["function"], item["sourceLine"]) == ("f", f"return a {operator} b")
        result = apply(source, item)
        assert result["mutated"] == source.replace(f"a {operator} b", f"a {item['replacement']} b")
        assert hashlib.sha256(result["mutated"].encode()).hexdigest() == item["mutatedHash"]
        assert result["diff"].startswith("--- a/pkg/box.py\n+++ b/pkg/box.py\n")


def test_each_operand_of_a_chained_comparison_is_mutated_separately():
    found = [item for item in mutations(MODULE) if item["function"] == "within"]
    changed = {ast.unparse(ast.parse(apply(MODULE, item)["mutated"]).body[-2].body[-1]) for item in found}
    assert changed == {
        "return low < x < high", "return low > x < high",
        "return low <= x <= high", "return low <= x >= high",
    }


def test_each_boolean_operand_is_removed_once_and_methods_are_named():
    found = [item for item in mutations(MODULE) if item["kind"] == "boolean-operand-removal"]
    changed = [ast.unparse(ast.parse(apply(MODULE, item)["mutated"]).body[-1].body[-1]) for item in found]
    assert sorted(changed) == [
        "return None", "return a and b and c", "return a and b or None", "return a and c or None",
        "return b and c or None",
    ]
    assert "Box.__init__" in {item["function"] for item in mutations(MODULE)}


def test_comments_strings_unicode_and_unsupported_operators_are_untouched():
    source = (
        '"""Not a comparison: a < b and c."""\n'
        "if (\"é <\" == 'x'  # == and\n"
        "        and None is not 1 in []):\n    pass\n"
    )
    found = mutations(source)
    assert [item["kind"] for item in found].count("comparison") == 1
    assert found[0]["function"] == "<module>"
    for item in found:
        mutated = apply(source, item)["mutated"]
        assert '"""Not a comparison: a < b and c."""' in mutated
        ast.parse(mutated)


def test_mutants_that_do_not_parse_or_repeat_are_rejected_with_a_reason():
    continued = "def f(a, b):\n    if a \\\n            and b:\n        return 1\n"
    result = target.enumerate_mutations(continued)
    assert [item["reason"] for item in result["rejected"]] == ["does not parse"]
    assert len(result["candidates"]) == 1
    with pytest.raises(ValueError):
        target.apply_mutation(continued, {
            key: value for key, value in result["rejected"][0].items() if key != "reason"
        }, "f.py")
    repeated = target.enumerate_mutations("x = a and a\n")
    assert [item["reason"] for item in repeated["rejected"]] == ["duplicate"]


def test_an_edit_with_a_different_tree_is_rejected():
    source = target.Source("x = a < b\n")
    edit = next(target.edits(source))
    wrong = target.Edit(**{**edit.__dict__, "replacement": ">"})
    assert target.mutate(source, wrong)[1] == "changes other syntax"
    assert target.mutate(source, edit)[1] is None
    with pytest.raises(ValueError):
        source.token_between(edit.parent.left, edit.parent.comparators[0], "and")
    with pytest.raises(ValueError):
        target.apply_mutation("x = a < b\n", {"kind": "other"}, "x.py")


# ---- prompt context ----

def test_context_returns_the_definition_and_only_related_tests():
    tests = "from pkg.box import Box\n\ndef test_a():\n    assert Box(1)\n\ndef test_boxes():\n    pass\n"
    context = target.prompt_context(MODULE, "Box.__init__", [tests])
    assert context["definition"].startswith("class Box:") and "def within" not in context["definition"]
    assert context["tests"] == "def test_a():\n    assert Box(1)"
    assert target.prompt_context(MODULE, "<module>", [])["definition"] == MODULE


# ---- generated test grammar ----

def test_validator_accepts_plain_tests_and_reports_assertion_ranges():
    assert target.validate_generated(VALID, "pkg.box", MODULE) == {
        "testNames": ["test_boundary"], "assertions": [[8, 8], [9, 9], [10, 11]],
    }
    direct = "from pytest import raises\nfrom pkg.box import Box\n\ndef test_a():\n    with raises(ValueError):\n        Box(9)\n"
    assert target.validate_generated(direct, "pkg.box", MODULE)["assertions"] == [[5, 6]]


@pytest.mark.parametrize("old,new", [
    ("import pytest", "import os"),
    ("import pytest", "import pytest as p"),
    ("import pytest", "from . import x"),
    ("import pytest", "from pytest import skip"),
    ("import pytest", "value = 1"),
    ("import Box, within", "import Box, within, os"),
    ("import Box, within", "import Box, within, _hidden"),
    ("from pkg.box import", "from pkg.other import"),
    ("def test_boundary", "@pytest.mark.skip\ndef test_boundary"),
    ("def test_boundary()", "def test_boundary(tmp_path)"),
    ("def test_boundary", "def boundary"),
    ("def test_boundary", "async def test_boundary"),
    ("    values =", "    pytest.skip()\n    values ="),
    ("    values =", "    x = pytest.skip\n    values ="),
    ("    values =", "    Box(1)\n    values ="),
    ("    values =", "    x = open('f')\n    values ="),
    ("    values =", "    Box = 1\n    values ="),
    ("    values =", "    x = __name__\n    values ="),
    ("    values =", "    x = Box.__class__\n    values ="),
    ("    values =", "    x = {}\n    x[1] = 2\n    values ="),
    ("    values =", "    assert True\n    values ="),
    ("    values =", "    import os\n    values ="),
    ("    values =", "    return\n    values ="),
    ("pytest.raises(ValueError, match=\"big\")", "open('f')"),
    ("pytest.raises(ValueError, match=\"big\")", "pytest.raises(BaseException)"),
    ("pytest.raises(ValueError, match=\"big\")", "pytest.raises(ValueError) as e"),
    ("        Box(3)\n", "        Box(3)\n        Box(4)\n"),
])
def test_validator_rejects_everything_outside_the_grammar(old, new):
    assert old in VALID
    with pytest.raises(ValueError):
        target.validate_generated(VALID.replace(old, new, 1), "pkg.box", MODULE)


@pytest.mark.parametrize("source", [
    "", "from pkg.box import Box\n", "def broken(:\n",
    "from pkg.box import Box\n\ndef test_a():\n    x = Box(1)\n",
    "import pytest\n\ndef test_a():\n    assert len('a') == 1\n",
    VALID + "\n\ndef test_boundary():\n    assert Box(1)\n",
])
def test_validator_requires_distinct_asserting_tests_of_the_module(source):
    with pytest.raises(ValueError):
        target.validate_generated(source, "pkg.box", MODULE)


# ---- pytest execution ----

def package_copy(tmp_path, tests, module=MODULE):
    copy = tmp_path / "copy"
    (copy / "pkg").mkdir(parents=True)
    (copy / "tests").mkdir()
    (copy / "pkg" / "__init__.py").write_text("")
    (copy / "pkg" / "box.py").write_text(module)
    (copy / "tests" / "test_box.py").write_text(tests)
    return copy


def run(copy, *options, selections=("tests/test_box.py",), timeout_ms=5000, environment=None):
    process = invoke(
        "pytest", "--package=pkg", "--import-root=.", f"--timeout-ms={timeout_ms}", *options,
        "--", *selections, cwd=copy, environment=environment,
    )
    report = copy / "report.json"
    return process, json.loads(report.read_text()) if report.exists() else None


def test_original_passes_and_mutant_fails_at_the_generated_assertion(tmp_path):
    copy = package_copy(tmp_path / "a", VALID)
    process, report = run(copy, "--doctest-modules", selections=("tests/test_box.py", "pkg/box.py"))
    assert process.returncode == report["exitCode"] == 0, process.stdout + process.stderr
    assert report["nodeIds"] == ["tests/test_box.py::test_boundary", "pkg/box.py::pkg.box.within"]
    assert report["importsInsideCopy"] is True
    assert report["imports"] == {"pkg": "pkg/__init__.py", "pkg.box": "pkg/box.py"}
    assert report["timeouts"] == [] and report["testLines"] == {}

    mutant = package_copy(tmp_path / "b", VALID, MODULE.replace("size >= LIMIT", "size > LIMIT"))
    process, report = run(mutant)
    assert process.returncode == 1
    assert report["testLines"] == {"tests/test_box.py::test_boundary": 10}
    failure = next(item for item in report["reports"] if item["outcome"] == "failed")
    assert (failure["exceptionType"], failure["path"]) == ("Failed", "tests/test_box.py")


def test_a_package_imported_from_elsewhere_is_reported_as_outside_the_copy(tmp_path):
    elsewhere = package_copy(tmp_path / "installed", "")
    copy = package_copy(tmp_path / "used", VALID)
    (copy / "tests" / "test_box.py").write_text(
        f"import sys\nsys.path.insert(0, {str(elsewhere)!r})\nfrom pkg.box import Box\n\n"
        "def test_a():\n    assert Box(1)\n"
    )
    process, report = run(copy)
    assert process.returncode == 0, process.stdout
    assert report["importsInsideCopy"] is False
    assert report["imports"]["pkg"] == str((elsewhere / "pkg" / "__init__.py").resolve())
    unused = package_copy(tmp_path / "unused", "def test_a():\n    assert True\n")
    assert run(unused)[1]["importsInsideCopy"] is False


def test_a_hanging_test_is_recorded_as_a_timeout_and_ends_the_run(tmp_path):
    hanging = "from pkg.box import Box\n\ndef test_hangs():\n    while True:\n        pass\n\ndef test_later():\n    pass\n"
    process, report = run(package_copy(tmp_path, hanging), timeout_ms=200)
    assert process.returncode != 0
    assert report["timeouts"] == ["tests/test_box.py::test_hangs"]
    assert not any(item["nodeId"].endswith("test_later") for item in report["reports"])


def test_excluded_tests_are_deselected(tmp_path):
    tests = "from pkg.box import Box\n\ndef test_a():\n    assert Box(1)\n\ndef test_b():\n    assert False\n"
    process, report = run(package_copy(tmp_path, tests), "--deselect=tests/test_box.py::test_b")
    assert process.returncode == 0
    assert report["nodeIds"] == ["tests/test_box.py::test_a"]


def test_only_declared_plugins_are_loaded(tmp_path):
    tests = "from pkg.box import Box\n\ndef test_a(pytestconfig):\n    assert pytestconfig.pluginmanager.hasplugin('extra')\n    assert Box(1)\n"
    copy = package_copy(tmp_path, tests)
    (copy / "extra.py").write_text("")
    assert run(copy, "--plugin=extra")[0].returncode == 0
    (copy / "report.json").unlink()
    assert run(copy)[0].returncode == 1


@pytest.mark.parametrize("selections", [
    ("../outside.py",), ("/tmp/test_x.py",), ("-q",), ("tests",), ("tests/missing.py",), (),
])
def test_only_explicit_files_of_the_copy_can_be_selected(selections, tmp_path):
    process, report = run(package_copy(tmp_path, VALID), selections=selections)
    assert process.returncode == 2 and report is None
    assert json.loads(process.stdout) == {"error": target.ERROR_MESSAGE}


def test_reports_are_never_overwritten_and_ambient_configuration_is_refused(tmp_path):
    copy = package_copy(tmp_path, VALID)
    for environment in (
        safe_environment(PYTEST_ADDOPTS="-x"), safe_environment(PYTEST_PLUGINS="x"),
        safe_environment(PYTEST_DISABLE_PLUGIN_AUTOLOAD=""),
    ):
        assert run(copy, environment=environment)[0].returncode == 2
    (copy / "report.json").write_text('"earlier evidence"')
    process, report = run(copy)
    assert process.returncode == 2 and report == "earlier evidence"
    outside = invoke(
        "pytest", "--package=pkg", "--import-root=..", "--timeout-ms=100", "--",
        "tests/test_box.py", cwd=copy,
    )
    assert outside.returncode == 2


def test_the_test_process_stops_when_nightproof_is_killed(tmp_path):
    slow = "import time\nfrom pkg.box import Box\n\ndef test_slow():\n    time.sleep(60)\n"
    copy = package_copy(tmp_path, slow)
    parent = subprocess.Popen(
        [sys.executable, "-c", (
            "import subprocess, sys\n"
            "child = subprocess.Popen(sys.argv[1:], stdout=subprocess.DEVNULL)\n"
            "print(child.pid, flush=True)\n"
            "child.wait()\n"
        ), sys.executable, str(DRIVER), "pytest", "--package=pkg", "--import-root=.",
         "--timeout-ms=60000", "--", "tests/test_box.py"],
        stdout=subprocess.PIPE, text=True, cwd=copy, env=safe_environment(),
    )
    child = int(parent.stdout.readline())
    time.sleep(2)
    os.kill(child, 0)
    parent.send_signal(signal.SIGKILL)
    parent.wait()
    deadline = time.time() + 10
    while time.time() < deadline:
        try:
            os.kill(child, 0)
        except ProcessLookupError:
            break
        time.sleep(0.1)
    else:
        os.kill(child, signal.SIGKILL)
        pytest.fail("The orphaned test process kept running.")
    assert not (copy / "report.json").exists()


# ---- command line ----

def test_replies_survive_log_redaction(tmp_path):
    source = "def f(token):\n    return token == 'password=x'\n"
    process = invoke("enumerate", cwd=tmp_path, payload={"source": source})
    assert process.returncode == 0 and "token" not in process.stdout
    candidate = json.loads(base64.b64decode(process.stdout))["candidates"][0]
    wanted = {key: value for key, value in candidate.items() if key != "mutatedHash"}
    process = invoke("apply", cwd=tmp_path, payload={"source": source, "mutation": wanted, "file": "f.py"})
    assert json.loads(base64.b64decode(process.stdout))["mutated"] == source.replace("==", "!=")
    process = invoke("context", cwd=tmp_path, payload={"source": source, "function": "f", "tests": []})
    assert json.loads(base64.b64decode(process.stdout))["definition"] == source.strip()
    process = invoke("validate", cwd=tmp_path, payload={"testSource": VALID, "module": "pkg.box", "source": MODULE})
    assert json.loads(base64.b64decode(process.stdout))["testNames"] == ["test_boundary"]


@pytest.mark.parametrize("arguments,payload", [
    (("enumerate",), {"source": "SECRET invalid("}), (("apply",), {}), (("unknown",), None),
])
def test_errors_are_static(arguments, payload, tmp_path):
    process = invoke(*arguments, cwd=tmp_path, payload=payload)
    assert process.returncode == 2
    assert json.loads(process.stdout) == {"error": target.ERROR_MESSAGE}
    assert process.stderr == ""
