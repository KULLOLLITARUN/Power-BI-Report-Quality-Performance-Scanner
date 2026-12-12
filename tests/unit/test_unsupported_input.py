"""Input pbiscan cannot scan must fail loudly, never report a clean 100.

A quality gate that passes on a typo'd path or an unsupported file is worse than no gate.
"""
from __future__ import annotations

import shutil
from pathlib import Path

import pytest
from click.testing import CliRunner

from pbiscan.cli import main
from pbiscan.extraction.pbip_reader import InputError
from pbiscan.service import ScanService

GOLDEN = Path(__file__).parent.parent / "golden"
FIXTURE = GOLDEN / "test_bidirectional"  # one model, one report, one finding


@pytest.fixture
def project(tmp_path: Path) -> Path:
    """A writable copy of a real project."""
    target = tmp_path / "project"
    shutil.copytree(FIXTURE, target)
    return target


class TestUnsupportedFiles:

    @pytest.mark.parametrize("name", ["Sales.pbix", "Sales.pbit", "Sales.PBIX"])
    def test_packaged_power_bi_files_say_how_to_get_a_project(self, tmp_path, name):
        file = tmp_path / name
        file.write_bytes(b"PK")
        with pytest.raises(InputError, match=r"Save as.*\.pbip"):
            ScanService.execute_scan(file)

    def test_a_vpax_file_is_refused_by_name(self, tmp_path):
        file = tmp_path / "model.vpax"
        file.write_bytes(b"PK")
        with pytest.raises(InputError, match=r"\.vpax"):
            ScanService.execute_scan(file)

    def test_any_other_file_is_refused(self, tmp_path):
        file = tmp_path / "notes.txt"
        file.write_text("hello", encoding="utf-8")
        with pytest.raises(InputError, match="not a .pbip file"):
            ScanService.execute_scan(file)

    def test_a_pbix_beside_a_real_project_does_not_scan_that_project(self, project):
        """The file's parent folder used to be scanned instead, so a .pbix scored its neighbour."""
        pbix = project / "Other.pbix"
        pbix.write_bytes(b"PK")
        with pytest.raises(InputError):
            ScanService.execute_scan(pbix)


class TestFolderWithoutAProject:

    def test_an_empty_folder_is_refused(self, tmp_path):
        with pytest.raises(InputError, match="No Power BI project found"):
            ScanService.execute_scan(tmp_path)

    def test_a_folder_of_unrelated_files_is_refused(self, tmp_path):
        (tmp_path / "readme.md").write_text("x", encoding="utf-8")
        (tmp_path / "data").mkdir()
        with pytest.raises(InputError, match="No Power BI project found"):
            ScanService.execute_scan(tmp_path)


class TestCliFailsInsteadOfPassingTheGate:

    @pytest.mark.parametrize("args", [["--fail-under", "90"], []])
    def test_pbix_exits_nonzero_and_never_says_clean(self, tmp_path, args):
        pbix = tmp_path / "Sales.pbix"
        pbix.write_bytes(b"PK")
        result = CliRunner().invoke(main, ["scan", str(pbix), *args])
        assert result.exit_code != 0
        assert "looks clean" not in result.output
        assert ".pbip" in result.output

    def test_empty_folder_exits_nonzero(self, tmp_path):
        result = CliRunner().invoke(main, ["scan", str(tmp_path), "--fail-under", "90"])
        assert result.exit_code != 0
        assert "looks clean" not in result.output


class TestSupportedShapesStillScan:
    """Controls: partial projects and the normal entry points must keep working."""

    def test_the_pbip_file_and_its_folder_both_scan(self, project):
        by_file = ScanService.execute_scan(project / "fixture.pbip")
        by_folder = ScanService.execute_scan(project)
        # Both entry points read the same project, and it really was scanned (not an empty result).
        assert [i.to_dict() for i in by_file.issues] == [i.to_dict() for i in by_folder.issues]
        assert "MODEL_BIDIRECTIONAL" in {i.rule_id for i in by_file.issues}

    def test_a_project_with_only_a_model_scans(self, project):
        shutil.rmtree(project / "fixture.Report")
        result = ScanService.execute_scan(project)
        assert "MODEL_BIDIRECTIONAL" in {i.rule_id for i in result.issues}

    def test_a_project_with_only_a_report_scans(self, project):
        shutil.rmtree(project / "fixture.SemanticModel")
        result = ScanService.execute_scan(project)
        assert result.report.report.pages  # the report was read


class TestMcpToolsReturnAnErrorStatus:
    """An agent gets a result it can read, not a crashed tool, when the path holds no project."""

    @pytest.mark.parametrize("handler_name", [
        "handle_scan_model", "handle_plan_remediation", "handle_get_measure_lineage",
    ])
    def test_an_empty_folder_returns_error(self, tmp_path, handler_name):
        from pbiscan.mcp import tools
        handler = getattr(tools, handler_name)
        args = (str(tmp_path), "Total") if handler_name == "handle_get_measure_lineage" else (str(tmp_path),)
        result = handler(*args)
        assert result["status"] == "ERROR"
        assert "No Power BI project found" in result["error"]

    def test_apply_remediation_returns_error_for_a_pbix(self, tmp_path):
        from pbiscan.mcp.tools import handle_apply_remediation
        pbix = tmp_path / "Sales.pbix"
        pbix.write_bytes(b"PK")
        result = handle_apply_remediation(str(pbix), ["REM-NONE"])
        assert result["status"] == "ERROR"
        assert ".pbip" in result["error"]

    def test_diff_returns_error_when_either_side_is_not_a_project(self, tmp_path):
        from pbiscan.mcp.tools import handle_diff_models
        result = handle_diff_models(str(tmp_path), str(FIXTURE))
        assert result["status"] == "ERROR"
