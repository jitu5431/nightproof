"""Deterministic fixtures exercise the adapter; no test generation occurs here."""

from __future__ import annotations

import ast
import importlib.util
import json
import os
from pathlib import Path
import subprocess
import sys

import pytest


ROOT = Path(__file__).resolve().parents[2]
DRIVER_PATH = ROOT / "python" / "nightproof_driver.py"
SPEC = importlib.util.spec_from_file_location("nightproof_driver", DRIVER_PATH)
assert SPEC is not None and SPEC.loader is not None
DRIVER = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(DRIVER)
SAMPLE = (ROOT / "samples" / "eligibility" / "eligibility.py").read_text()
# Deterministic validator fixture, not a production generated-test fallback.
VALID_TEST = "from eligibility import is_eligible\n\ndef test_boundary():\n    assert is_eligible(18)\n"


def safe_environment():
    # No inherited credentials, even when this trusted unit suite is run directly.
    environment = {
        "PATH": "/usr/bin:/bin",
        "PYTEST_DISABLE_PLUGIN_AUTOLOAD": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
    }
    # Set by coverage.py only while measuring, so driver subprocesses are counted too.
    if "COVERAGE_PROCESS_CONFIG" in os.environ:
        environment["COVERAGE_PROCESS_CONFIG"] = os.environ["COVERAGE_PROCESS_CONFIG"]
    return environment


def invoke(*arguments, cwd, payload=None, environment=None):
    return subprocess.run(
        [sys.executable, str(DRIVER_PATH), *arguments],
        input=json.dumps(payload) if payload is not None else None,
        text=True, capture_output=True, cwd=cwd,
        env=environment or safe_environment(), timeout=30,
    )


def test_runtime_is_explicitly_python_312():
    assert sys.version_info[:2] == (3, 12)


def test_exact_sample_mutation_and_unified_diff():
    result = DRIVER.plan_source(SAMPLE)
    assert set(result) == {"original", "mutated", "line", "column", "diff"}
    assert result["original"] == SAMPLE
    assert result["mutated"] == SAMPLE.replace("return age >= 18", "return age > 18")
    assert result["line"] == 9
    assert result["column"] == SAMPLE.splitlines()[8].index(">=")
    assert result["diff"].startswith("--- a/eligibility.py\n+++ b/eligibility.py\n")
    assert "-    return age >= 18\n+    return age > 18\n" in result["diff"]
    original_tree = ast.parse(SAMPLE)
    original_tree.body[1].body[1].value.ops[0] = ast.Gt()
    assert ast.dump(ast.parse(result["mutated"])) == ast.dump(original_tree)


@pytest.mark.parametrize("newline", ["\n", "\r\n"])
def test_only_operator_token_changes_despite_comments_and_unicode(newline):
    source = newline.join([
        '"""Unicode é and \u2028 and >= in a module docstring."""',
        "def is_eligible(age):",
        '    """Boundary >=; é."""',
        "    return (age  # >= in a comment",
        "            >= 18)  # >= remains",
        "",
    ])
    result = DRIVER.plan_source(source)
    assert result["mutated"] == source.replace("            >= 18", "            > 18")
    assert (result["line"], result["column"]) == (5, 12)


@pytest.mark.parametrize("source", [
    SAMPLE.replace(">= 18", "> 18"),
    SAMPLE.replace(">= 18", ">= 19"),
    SAMPLE.replace(">= 18", ">= True"),
    SAMPLE.replace(">= 18", ">= 18.0"),
    SAMPLE.replace(">= 18", ">= 18 >= 0"),
    SAMPLE.replace("return age >= 18", "return age >= 18 and True"),
    SAMPLE.replace("return age >= 18", "return other >= 18"),
    SAMPLE + SAMPLE,
    SAMPLE + "\nprint('side effect')\n",
    SAMPLE.replace("def is_eligible", "@decorator\ndef is_eligible"),
    SAMPLE.replace("def is_eligible", "async def is_eligible"),
    SAMPLE.replace("age: int", "age: int = 18"),
    SAMPLE.replace("age: int", "age: int, other=0"),
    SAMPLE.replace("age: int", "age: int, /"),
    SAMPLE.replace("age: int", "age: attack()"),
    SAMPLE.replace("-> bool", "-> attack()"),
    SAMPLE.replace("return age >= 18", "pass\n    return age >= 18"),
    'def is_eligible(age):\n    return age >= 18\n',
    "def is_eligible(:\n",
    "",
    None,
])
def test_plan_rejects_ambiguity_already_changed_and_source_mismatch(source):
    with pytest.raises(ValueError):
        DRIVER.plan_source(source)


@pytest.mark.parametrize("assertion", [
    "is_eligible(18)", "is_eligible(18) is True", "is_eligible(18) == True",
])
@pytest.mark.parametrize("docstrings", [False, True])
def test_validator_accepts_exact_boundary_grammar(assertion, docstrings):
    source = VALID_TEST.replace("is_eligible(18)\n", f"{assertion}\n")
    if docstrings:
        source = '"""Module documentation."""\n' + source.replace(
            "    assert", '    """Test documentation."""\n    assert',
        )
    assert DRIVER.validate_test(source) == {
        "testName": "test_boundary", "assertionLine": 6 if docstrings else 4,
        "testId": "test_generated_boundary.py::test_boundary",
    }


@pytest.mark.parametrize("expression", [
    "False", "0", "1 == 2", "True", "is_eligible(17)", "is_eligible(19)",
    "is_eligible(18.0)", "is_eligible(True)", "is_eligible(age=18)",
    "is_eligible(*(18,))", "is_eligible(18, 19)", "not is_eligible(18)",
    "is_eligible(18) is False", "is_eligible(18) == 1", "True == is_eligible(18)",
    "is_eligible(18) is True is True", "is_eligible(18) or True",
    "other(18)", "eligibility.is_eligible(18)", "__import__('os').system('false')",
    "is_eligible((age := 18))", "is_eligible(18), dangerous()",
])
def test_validator_rejects_incorrect_or_executable_assertions(expression):
    with pytest.raises(ValueError):
        DRIVER.validate_test(VALID_TEST.replace("is_eligible(18)\n", expression + "\n"))


@pytest.mark.parametrize("source", [
    VALID_TEST.replace("from eligibility import is_eligible", "import eligibility"),
    VALID_TEST.replace("from eligibility", "from .eligibility"),
    VALID_TEST.replace("import is_eligible", "import is_eligible as is_eligible"),
    VALID_TEST.replace("import is_eligible", "import is_eligible, other"),
    "import os\n" + VALID_TEST,
    "# coding: unicode_escape\n" + VALID_TEST + "# \\nraise RuntimeError('hidden code')\n",
    "# coding: latin-1\n" + VALID_TEST,
    "# coding: nonexistent_encoding\n" + VALID_TEST,
    VALID_TEST + "\nprint('malicious')\n",
    VALID_TEST + "\ndef test_second():\n    assert False\n",
    VALID_TEST.replace("def test_boundary", "@pytest.mark.skip\ndef test_boundary"),
    VALID_TEST.replace("def test_boundary", "@pytest.mark.xfail\ndef test_boundary"),
    VALID_TEST.replace("def test_boundary", "@pytest.fixture\ndef test_boundary"),
    VALID_TEST.replace("def test_boundary", "async def test_boundary"),
    VALID_TEST.replace("test_boundary()", "test_boundary(request)"),
    VALID_TEST.replace("test_boundary()", "test_boundary(*args)"),
    VALID_TEST.replace("test_boundary()", "test_boundary(**kwargs)"),
    VALID_TEST.replace("test_boundary()", "test_boundary() -> dangerous()"),
    VALID_TEST.replace("test_boundary()", "test_boundary[T]()"),
    VALID_TEST.replace("test_boundary", "boundary"),
    VALID_TEST.replace("    assert", "    pytest.skip()\n    assert"),
    VALID_TEST.replace("    assert", "    return\n    assert"),
    VALID_TEST.replace("    assert", "    try:\n        assert") + "    except Exception:\n        pass\n",
    VALID_TEST.replace("    assert", "    if False:\n        assert"),
    VALID_TEST.replace("    assert", "    global is_eligible\n    assert"),
    VALID_TEST + "    assert False\n",
    VALID_TEST.replace("    assert is_eligible(18)", "    pass"),
    VALID_TEST.replace("is_eligible(18)", "is_eligible(18), 'message'"),
    "def broken(:\n",
    "",
    None,
])
def test_validator_rejects_disabled_extra_and_malicious_code(source):
    with pytest.raises(ValueError):
        DRIVER.validate_test(source)


def test_validator_enforces_utf8_byte_limit():
    padding = DRIVER.MAX_TEST_BYTES - len(VALID_TEST.encode()) - 2
    assert DRIVER.validate_test(VALID_TEST + "# " + "a" * padding)
    with pytest.raises(ValueError):
        DRIVER.validate_test(VALID_TEST + "# " + "a" * (padding + 1))
    with pytest.raises(ValueError):
        DRIVER.validate_test(VALID_TEST + "# " + "é" * (padding // 2 + 1))
    with pytest.raises(ValueError):
        DRIVER.validate_test(VALID_TEST + "# \ud800")


def test_validation_does_not_execute_rejected_source(tmp_path):
    marker = tmp_path / "executed"
    malicious = f"open({str(marker)!r}, 'w').write('oops')\n" + VALID_TEST
    with pytest.raises(ValueError):
        DRIVER.validate_test(malicious)
    assert not marker.exists()


@pytest.mark.parametrize("command,payload,key", [
    ("plan", {"source": SAMPLE}, "mutated"),
    ("validate", {"testSource": VALID_TEST}, "testName"),
])
def test_json_cli_works_independently_of_cwd(command, payload, key, tmp_path):
    process = invoke(command, cwd=tmp_path, payload=payload)
    assert process.returncode == 0, process.stderr
    assert key in json.loads(process.stdout)
    assert process.stderr == ""


@pytest.mark.parametrize("arguments,payload", [
    (("validate",), {"testSource": "SECRET invalid("}),
    (("plan",), {"source": "SECRET invalid("}),
    (("validate",), {"wrong": "SECRET"}),
    (("validate",), {"testSource": VALID_TEST, "extra": "SECRET"}),
    (("plan",), ["SECRET"]),
    (("unknownSECRET",), None),
    (("validate", "--SECRET"), None),
])
def test_cli_errors_are_static_safe_json(arguments, payload, tmp_path):
    process = invoke(*arguments, cwd=tmp_path, payload=payload)
    assert process.returncode == 2
    assert json.loads(process.stdout) == {"error": DRIVER.ERROR_MESSAGE}
    assert "SECRET" not in process.stdout + process.stderr
    assert process.stderr == ""


def run_copy(tmp_path, source, test_source, selection="test_generated_boundary.py", extra_files=None):
    isolated = tmp_path / "isolated"
    isolated.mkdir()
    (isolated / "eligibility.py").write_text(source)
    (isolated / "test_generated_boundary.py").write_text(test_source)
    for filename, contents in (extra_files or {}).items():
        (isolated / filename).write_text(contents)
    process = invoke("pytest", "--", selection, cwd=isolated)
    return process, json.loads((isolated / "report.json").read_text())


def test_pytest_original_passes_and_mutant_fails_at_assertion(tmp_path):
    original = tmp_path / "original"
    mutant = tmp_path / "mutant"
    original.mkdir()
    mutant.mkdir()
    for root, source, exit_code in (
        (original, SAMPLE, 0), (mutant, DRIVER.plan_source(SAMPLE)["mutated"], 1),
    ):
        process, report = run_copy(root, source, VALID_TEST)
        assert process.returncode == exit_code, process.stdout + process.stderr
        assert set(report) == {"exitCode", "collected", "nodeIds", "collectionErrors", "reports"}
        assert report["exitCode"] == exit_code
        assert report["collected"] == 1
        assert report["nodeIds"] == ["test_generated_boundary.py::test_boundary"]
        assert report["collectionErrors"] == []
        assert [phase["phase"] for phase in report["reports"]] == ["setup", "call", "teardown"]
        call = report["reports"][1]
        assert set(call) == {"nodeId", "phase", "outcome", "exceptionType", "exceptionMessage", "path", "line"}
        assert call["outcome"] == ("failed" if exit_code else "passed")
        assert call["exceptionType"] == ("AssertionError" if exit_code else None)
        assert call["exceptionMessage"] == ("" if exit_code else None)
        assert call["path"] == "test_generated_boundary.py"
        if exit_code:
            assert call["line"] == 4
        assert [path.name for path in root.iterdir()] == ["isolated"]
        assert sorted(path.name for path in (root / "isolated").iterdir()) == [
            "eligibility.py", "report.json", "test_generated_boundary.py",
        ]


def test_pytest_ignores_parent_config_and_unselected_files(tmp_path):
    (tmp_path / "conftest.py").write_text("raise RuntimeError('outside conftest must not load')\n")
    (tmp_path / "pytest.ini").write_text("[pytest]\naddopts = --not-a-real-option\n")
    source = VALID_TEST + "\ndef test_unselected():\n    assert False\n"
    process, report = run_copy(
        tmp_path, SAMPLE, source, "test_generated_boundary.py::test_boundary",
        {"test_unselected.py": "raise RuntimeError('unselected must not import')\n"},
    )
    assert process.returncode == 0, process.stdout + process.stderr
    assert report["nodeIds"] == ["test_generated_boundary.py::test_boundary"]
    assert report["collected"] == 1


def test_pytest_collection_errors_are_structured(tmp_path):
    process, report = run_copy(tmp_path, SAMPLE, "def invalid(:\n")
    assert process.returncode == report["exitCode"] == 2
    assert report["collected"] == 0
    assert report["nodeIds"] == []
    assert report["reports"] == []
    assert report["collectionErrors"]
    assert all(isinstance(error, str) for error in report["collectionErrors"])
    assert "SyntaxError" in report["collectionErrors"][0]


@pytest.mark.parametrize("failure_phase", ["setup", "teardown"])
def test_pytest_preserves_fixture_exception_type_and_phase(failure_phase, tmp_path):
    # Deterministic reporting fixture; intentionally outside the generated grammar.
    fixture = (
        "import pytest\n\n@pytest.fixture\ndef broken():\n"
        + ("    yield\n" if failure_phase == "teardown" else "")
        + "    raise RuntimeError('fixture failure')\n\n"
        + "def test_fixture(broken):\n    assert True\n"
    )
    process, report = run_copy(tmp_path, SAMPLE, fixture)
    assert process.returncode == report["exitCode"] == 1
    failure = [phase for phase in report["reports"] if phase["outcome"] == "failed"]
    assert len(failure) == 1
    assert failure[0]["phase"] == failure_phase
    assert failure[0]["exceptionType"] == "RuntimeError"
    assert failure[0]["exceptionMessage"] == "fixture failure"
    assert failure[0]["path"] == "test_generated_boundary.py"
    assert failure[0]["line"] == (6 if failure_phase == "teardown" else 5)


@pytest.mark.parametrize("selection", [".", "../test_outside.py", "/tmp/test_outside.py", "-q", "test_missing.py"])
def test_pytest_rejects_nonisolated_or_implicit_selection(selection, tmp_path):
    process = invoke("pytest", "--", selection, cwd=tmp_path)
    assert process.returncode == 2
    assert json.loads(process.stdout) == {"error": DRIVER.ERROR_MESSAGE}
    assert not (tmp_path / "report.json").exists()


@pytest.mark.parametrize("option", ["--report", "--directory"])
def test_pytest_arguments_cannot_choose_the_evidence_location(option, tmp_path):
    isolated = tmp_path / "isolated"
    isolated.mkdir()
    (isolated / "test_ok.py").write_text("def test_ok():\n    pass\n")
    outside = tmp_path / "outside"
    process = invoke("pytest", option, str(outside), "--", "test_ok.py", cwd=isolated)
    assert process.returncode == 2
    assert json.loads(process.stdout) == {"error": DRIVER.ERROR_MESSAGE}
    assert not outside.exists()
    assert [path.name for path in isolated.iterdir()] == ["test_ok.py"]


def test_pytest_never_overwrites_an_existing_report(tmp_path):
    (tmp_path / "test_ok.py").write_text("def test_ok():\n    pass\n")
    report = tmp_path / "report.json"
    report.write_text("earlier evidence")
    process = invoke("pytest", "--", "test_ok.py", cwd=tmp_path)
    assert process.returncode == 2
    assert report.read_text() == "earlier evidence"


def test_pytest_requires_plugin_autoload_disabled(tmp_path):
    environment = safe_environment()
    environment.pop("PYTEST_DISABLE_PLUGIN_AUTOLOAD")
    process = invoke(
        "pytest", "--", "test_something.py", cwd=tmp_path, environment=environment,
    )
    assert process.returncode == 2
    assert json.loads(process.stdout) == {"error": DRIVER.ERROR_MESSAGE}
