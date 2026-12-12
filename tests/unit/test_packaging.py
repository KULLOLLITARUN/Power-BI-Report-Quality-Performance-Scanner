"""Guards for what a pip install of pbiscan delivers.

pyproject.toml is read as text: tomllib only exists from Python 3.11 and the project supports 3.10.
"""
from __future__ import annotations

import re
import sys
from pathlib import Path

from click.testing import CliRunner

from pbiscan import __version__
from pbiscan.cli import main

REPO_ROOT = Path(__file__).parent.parent.parent
PYPROJECT = (REPO_ROOT / "pyproject.toml").read_text(encoding="utf-8")


def _project_section() -> str:
    """The text of the [project] table, up to the next top-level table header."""
    match = re.search(r"^\[project\]\n(.*?)(?=^\[(?!project\.)|\Z)", PYPROJECT, re.MULTILINE | re.DOTALL)
    assert match, "pyproject.toml has no [project] table"
    return match.group(1)


def test_pyproject_and_package_report_the_same_version():
    """A release tag is checked against pyproject.toml; users see pbiscan.__version__."""
    match = re.search(r'^version = "([^"]+)"', _project_section(), re.MULTILINE)
    assert match and match.group(1) == __version__


def test_changelog_has_an_unreleased_section():
    text = (REPO_ROOT / "CHANGELOG.md").read_text(encoding="utf-8")
    assert re.search(r"^## \[Unreleased\]", text, re.MULTILINE)


def test_files_the_wheel_must_carry_exist_in_the_source_tree():
    """pyproject lists these as package data; a missing one would ship a broken wheel."""
    package = REPO_ROOT / "pbiscan"
    assert list((package / "render" / "templates").glob("*.j2"))
    assert (package / "studio" / "dist" / "index.html").is_file()


def test_project_metadata_is_complete_enough_for_pypi():
    section = _project_section()
    for key in ("name", "version", "description", "readme", "requires-python", "license", "classifiers", "authors"):
        assert re.search(rf"^{re.escape(key)}\s*=", section, re.MULTILINE), f"[project] is missing '{key}'"
    assert re.search(r"^\[project\.urls\]", PYPROJECT, re.MULTILINE)
    assert re.search(r'^pbiscan = "pbiscan\.cli:main"', PYPROJECT, re.MULTILINE)


def test_studio_without_its_extra_explains_how_to_install_it(monkeypatch):
    """A base install has no fastapi or uvicorn; `pbiscan studio` must say so, not show a traceback."""
    monkeypatch.setitem(sys.modules, "uvicorn", None)  # makes `import uvicorn` raise ImportError
    result = CliRunner().invoke(main, ["studio", "--no-browser"])
    assert result.exit_code != 0
    assert "pbiscan[studio]" in result.output
    assert not isinstance(result.exception, ImportError)
