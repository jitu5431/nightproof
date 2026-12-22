"""The span helper parses source text and never executes it."""

from __future__ import annotations

import json
from pathlib import Path
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[2]
HELPER = ROOT / "python" / "nightproof_spans.py"
SOURCE = '''raise RuntimeError("never executed")

@decorated
def outer(a):
    def inner():
        return a
    return inner


class Box:
    if True:
        async def get(self):
            return 1
'''


def invoke(operation, payload):
    return subprocess.run(
        [sys.executable, str(HELPER), operation], input=payload, capture_output=True, text=True,
        timeout=10, check=False,
    )


def test_spans_are_nested_qualified_and_include_decorators():
    process = invoke("function_spans", json.dumps({"source": SOURCE}))
    assert process.returncode == 0
    assert json.loads(process.stdout) == [
        {"name": "outer", "start": 3, "end": 7},
        {"name": "outer.inner", "start": 5, "end": 6},
        {"name": "Box.get", "start": 12, "end": 13},
    ]


def test_invalid_requests_are_refused_without_details():
    for operation, payload in [
        ("execute", json.dumps({"source": ""})),
        ("function_spans", "not json"),
        ("function_spans", json.dumps({"source": "def ("})),
        ("function_spans", json.dumps({})),
    ]:
        process = invoke(operation, payload)
        assert process.returncode == 2
        assert "rejected" in json.loads(process.stdout)["error"]
        assert process.stderr == ""
