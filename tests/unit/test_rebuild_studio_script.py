"""tools/rebuild_studio.py: the helper that regenerates the committed Studio bundle."""
from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest

SCRIPT = Path(__file__).parent.parent.parent / "tools" / "rebuild_studio.py"


@pytest.fixture(scope="module")
def script():
    spec = importlib.util.spec_from_file_location("rebuild_studio", SCRIPT)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_outside_dist_keeps_only_files_a_human_must_fix(script):
    paths = [
        "pbiscan/studio/dist/index.html",
        "pbiscan/studio/dist/assets/index-abc.js",
        "pbiscan/studio/dist",
        "CHANGELOG.md",
        "studio-ui/src/App.tsx",
        "pbiscan/studio/distant.txt",   # a different path that merely starts the same
    ]
    assert script.outside_dist(paths) == ["CHANGELOG.md", "studio-ui/src/App.tsx", "pbiscan/studio/distant.txt"]


def test_outside_dist_reads_windows_separators(script):
    assert script.outside_dist(["pbiscan\studio\dist\index.html", "README.md"]) == ["README.md"]


def test_help_runs_without_building(script, capsys):
    with pytest.raises(SystemExit) as exit_info:
        script.main(["--help"])
    assert exit_info.value.code == 0
    assert "--no-stage" in capsys.readouterr().out


def test_gitattributes_marks_the_bundle_generated():
    text = (SCRIPT.parent.parent / ".gitattributes").read_text(encoding="utf-8")
    assert "pbiscan/studio/dist/** linguist-generated=true" in text
