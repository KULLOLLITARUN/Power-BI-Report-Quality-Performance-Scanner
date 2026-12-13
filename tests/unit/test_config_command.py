"""`pbiscan config` prints a complete starting config, for people who installed from PyPI.

A pip install has no rules.config.json to copy, so the command is the only way to get one.
"""
from __future__ import annotations

import json
from pathlib import Path

from click.testing import CliRunner

from pbiscan.cli import main
from pbiscan.engine.scoring import load_config
from pbiscan.service import DEFAULT_CONFIG, ScanService, default_config

REPO_ROOT = Path(__file__).parent.parent.parent
GOLDEN = REPO_ROOT / "tests" / "golden"
RULES_CONFIG = json.loads((REPO_ROOT / "rules.config.json").read_text(encoding="utf-8"))


def run(*args: str):
    return CliRunner().invoke(main, ["config", *args])


class TestPrinting:

    def test_prints_valid_json_that_equals_the_built_in_config(self):
        result = run()
        assert result.exit_code == 0
        assert json.loads(result.output) == default_config()

    def test_has_every_key_a_config_file_needs(self):
        printed = json.loads(run().output)
        for key in ("weights", "deductions", "thresholds", "dax_suspicious_patterns"):
            assert key in printed

    def test_output_is_plain_ascii(self):
        """It must read the same on any console; a pattern description has a dash that json escapes."""
        assert run().output.isascii()

    def test_does_not_change_the_built_in_default_it_copies(self):
        before = json.dumps(DEFAULT_CONFIG, sort_keys=True)
        config = default_config()
        config["weights"]["model"] = 0.99
        config["deductions"].clear()
        assert json.dumps(DEFAULT_CONFIG, sort_keys=True) == before

    def test_does_not_depend_on_a_rules_config_json_in_the_current_folder(self):
        runner = CliRunner()
        with runner.isolated_filesystem():
            result = runner.invoke(main, ["config"])
        assert result.exit_code == 0
        assert json.loads(result.output) == default_config()


class TestStaysInStepWithRulesConfigJson:
    """rules.config.json is what a source checkout uses; the built-in copy must not drift from it."""

    def test_scoring_settings_match(self):
        printed = default_config()
        for key in ("weights", "deductions", "thresholds"):
            assert printed[key] == RULES_CONFIG[key]

    def test_suspicious_patterns_match(self):
        printed = [p["pattern"] for p in default_config()["dax_suspicious_patterns"]]
        assert printed == [p["pattern"] for p in RULES_CONFIG["dax_suspicious_patterns"]]


class TestSavingAndUsingIt:

    def test_the_saved_file_loads_as_a_config(self, tmp_path):
        target = tmp_path / "team.config.json"
        assert run("--out", str(target)).exit_code == 0
        assert load_config(target) == default_config()

    def test_a_scan_with_the_saved_file_matches_a_scan_with_no_config(self, tmp_path):
        """This is why it is safe to start from: nothing changes until the user edits it."""
        target = tmp_path / "team.config.json"
        run("--out", str(target))
        for name in ("test_bidirectional", "test_nested_calculate", "test_visualbloat"):
            fixture = GOLDEN / name
            plain = ScanService.execute_scan(fixture, config=default_config())
            saved = ScanService.execute_scan(fixture, config_path=target)
            assert [i.to_dict() for i in saved.issues] == [i.to_dict() for i in plain.issues], name
            assert saved.overall_score == plain.overall_score, name

    def test_it_can_be_used_from_the_command_line(self, tmp_path):
        target = tmp_path / "team.config.json"
        run("--out", str(target))
        result = CliRunner().invoke(main, ["scan", str(GOLDEN / "test_bidirectional"), "--config", str(target)])
        assert result.exit_code == 0
        assert "MODEL_BIDIRECTIONAL" in result.output

    def test_an_edited_threshold_takes_effect(self, tmp_path):
        """test_visualbloat has 16 visuals on a page, one over the default limit of 15."""
        fixture = GOLDEN / "test_visualbloat"
        target = tmp_path / "team.config.json"
        run("--out", str(target))
        before = ScanService.execute_scan(fixture, config_path=target)
        assert any(i.rule_id == "REPORT_VISUAL_BLOAT" for i in before.issues)

        config = json.loads(target.read_text(encoding="utf-8"))
        config["thresholds"]["maxVisualsPerPage"] = 100
        target.write_text(json.dumps(config), encoding="utf-8")
        after = ScanService.execute_scan(fixture, config_path=target)
        assert not any(i.rule_id == "REPORT_VISUAL_BLOAT" for i in after.issues)


class TestWritingTheFile:

    def test_refuses_to_replace_an_existing_file(self, tmp_path):
        target = tmp_path / "keep.json"
        target.write_text("mine", encoding="utf-8")
        result = run("--out", str(target))
        assert result.exit_code != 0
        assert "--force" in result.output
        assert target.read_text(encoding="utf-8") == "mine"

    def test_force_replaces_it(self, tmp_path):
        target = tmp_path / "keep.json"
        target.write_text("mine", encoding="utf-8")
        assert run("--out", str(target), "--force").exit_code == 0
        assert json.loads(target.read_text(encoding="utf-8")) == default_config()

    def test_writing_prints_where_it_went_and_not_the_config(self, tmp_path):
        target = tmp_path / "new.json"
        result = run("--out", str(target))
        assert str(target) in result.output
        assert "weights" not in result.output
