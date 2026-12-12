"""Custom rules declared in the config file (pbiscan/rules/custom.py)."""
from __future__ import annotations

import copy
import json
from pathlib import Path

import pytest

from pbiscan.engine.scoring import ConfigError
from pbiscan.rules.custom import parse_custom_rules
from pbiscan.service import ScanService

REPO_ROOT = Path(__file__).parent.parent.parent
FIXTURE = REPO_ROOT / "tests" / "golden" / "test_iferror_usage"  # measures: TotalSales, RiskyShare, ...
BASE_CONFIG = json.loads((REPO_ROOT / "rules.config.json").read_text(encoding="utf-8"))

RULE = {
    "id": "CUSTOM_MEASURE_PREFIX",
    "scope": "measure",
    "field": "name",
    "op": "not_matches",
    "pattern": "^Risky",
    "severity": "MEDIUM",
    "message": "Measure names must start with Risky.",
}


def config_with(*rules: dict) -> dict:
    config = copy.deepcopy(BASE_CONFIG)
    config["custom_rules"] = [dict(r) for r in rules]
    return config


def scan(*rules: dict):
    return ScanService.execute_scan(FIXTURE, config=config_with(*rules))


def custom_issues(result, rule_id: str):
    return [i for i in result.issues if i.rule_id == rule_id]


class TestValidation:

    def test_no_custom_rules_is_fine(self):
        assert parse_custom_rules({}) == []
        assert parse_custom_rules({"custom_rules": []}) == []

    def test_a_valid_rule_parses(self):
        (rule,) = parse_custom_rules(config_with(RULE))
        assert (rule.id, rule.category, rule.severity) == ("CUSTOM_MEASURE_PREFIX", "dax", "MEDIUM")

    @pytest.mark.parametrize("key", ["id", "scope", "field", "op", "pattern", "severity", "message"])
    def test_a_missing_required_key_is_rejected(self, key):
        rule = {k: v for k, v in RULE.items() if k != key}
        with pytest.raises(ConfigError, match=key):
            parse_custom_rules(config_with(rule))

    @pytest.mark.parametrize(
        ("change", "match"),
        [
            ({"scope": "visual"}, "scope"),
            ({"field": "colour"}, "field"),
            ({"field": "partition_source"}, "field"),  # a table field, not a measure field
            ({"op": "equals"}, "op"),
            ({"severity": "SEVERE"}, "severity"),
            ({"pattern": "("}, "regular expression"),
            ({"pattern": "a" * 501}, "longer than"),
            ({"id": "lower_case"}, "id"),
            ({"id": "DAX_UNUSED_MEASURE"}, "built-in"),
            ({"title": "x" * 81}, "title"),
            ({"message": "  "}, "message"),
            ({"ignore_case": "yes"}, "ignore_case"),
            ({"severty": "HIGH"}, "unknown"),  # a typo must not be ignored
        ],
    )
    def test_a_bad_definition_is_rejected(self, change, match):
        with pytest.raises(ConfigError, match=match):
            parse_custom_rules(config_with({**RULE, **change}))

    def test_duplicate_ids_are_rejected(self):
        with pytest.raises(ConfigError, match="more than one"):
            parse_custom_rules(config_with(RULE, RULE))

    def test_a_severity_without_a_deduction_is_rejected(self):
        config = config_with(RULE)
        del config["deductions"]["MEDIUM"]
        with pytest.raises(ConfigError, match="deductions"):
            parse_custom_rules(config)

    def test_custom_rules_must_be_a_list(self):
        with pytest.raises(ConfigError, match="list"):
            parse_custom_rules({"custom_rules": {"id": "X"}})

    def test_a_broken_rule_stops_the_scan(self):
        with pytest.raises(ConfigError):
            scan({**RULE, "pattern": "("})


class TestDetection:

    def test_not_matches_flags_names_that_fail_the_pattern(self):
        issues = custom_issues(scan(RULE), "CUSTOM_MEASURE_PREFIX")
        flagged = {i.location for i in issues}
        assert "Measure: TotalSales" in flagged
        assert "Measure: RiskyShare" not in flagged
        assert "Measure: RiskyCheck" not in flagged

    def test_matches_flags_names_that_fit_the_pattern(self):
        issues = custom_issues(scan({**RULE, "op": "matches"}), "CUSTOM_MEASURE_PREFIX")
        assert {i.location for i in issues} == {"Measure: RiskyShare", "Measure: RiskyCheck"}

    def test_ignore_case(self):
        rule = {**RULE, "op": "matches", "pattern": "^risky"}
        assert custom_issues(scan(rule), "CUSTOM_MEASURE_PREFIX") == []
        issues = custom_issues(scan({**rule, "ignore_case": True}), "CUSTOM_MEASURE_PREFIX")
        assert len(issues) == 2

    def test_expression_field(self):
        rule = {**RULE, "id": "CUSTOM_NO_SUM", "field": "expression", "op": "matches", "pattern": r"\bSUM\("}
        issues = custom_issues(scan(rule), "CUSTOM_NO_SUM")
        assert {i.location for i in issues} >= {"Measure: TotalSales", "Measure: RiskyShare"}

    def test_calculated_column_and_table_scopes(self):
        column_rule = {
            **RULE, "id": "CUSTOM_CALC_COLUMN", "scope": "calculated_column", "op": "matches", "pattern": "^Amount$",
        }
        table_rule = {
            **RULE, "id": "CUSTOM_TABLE_NAME", "scope": "table", "op": "matches", "pattern": "^Sales$",
        }
        result = scan(column_rule, table_rule)
        calc = custom_issues(result, "CUSTOM_CALC_COLUMN")
        assert [i.location for i in calc] == ["Column: Sales[Amount]"]
        assert calc[0].category == "dax"
        tables = custom_issues(result, "CUSTOM_TABLE_NAME")
        assert [i.location for i in tables] == ["Table: Sales"]
        assert tables[0].category == "model"

    def test_column_scope_covers_source_columns_only(self):
        # test_highcardinality has real columns; its calculated columns (if any) are not in this scope.
        fixture = REPO_ROOT / "tests" / "golden" / "test_highcardinality"
        rule = {**RULE, "id": "CUSTOM_ANY_COLUMN", "scope": "column", "op": "matches", "pattern": ".*"}
        result = ScanService.execute_scan(fixture, config=config_with(rule))
        issues = custom_issues(result, "CUSTOM_ANY_COLUMN")
        assert issues
        assert all(i.category == "model" for i in issues)

    def test_page_scope(self):
        rule = {**RULE, "id": "CUSTOM_PAGE_NAME", "scope": "page", "pattern": "^Overview$"}
        issues = custom_issues(scan(rule), "CUSTOM_PAGE_NAME")
        assert [i.location for i in issues] == ["Page: Page 1"]
        assert issues[0].category == "report"


class TestOutput:

    def test_the_issue_carries_the_rules_own_text_and_severity(self):
        rule = {**RULE, "title": "Measure prefix", "recommendation": "Rename the measure."}
        issue = custom_issues(scan(rule), "CUSTOM_MEASURE_PREFIX")[0]
        assert (issue.title, issue.issue, issue.recommendation) == (
            "Measure prefix", RULE["message"], "Rename the measure.",
        )
        assert (issue.severity, issue.confidence) == ("MEDIUM", 100)
        assert "does not match" in issue.evidence

    def test_custom_findings_lower_the_score(self):
        without = ScanService.execute_scan(FIXTURE, config=config_with())
        with_rule = scan(RULE)
        assert with_rule.category_scores["dax"] < without.category_scores["dax"]

    def test_custom_findings_reach_sarif_and_junit(self):
        result = scan(RULE)
        assert "CUSTOM_MEASURE_PREFIX" in result.to_sarif()
        assert "CUSTOM_MEASURE_PREFIX" in result.to_junit()

    def test_a_suppression_hides_a_custom_finding(self, tmp_path):
        suppressions = tmp_path / "pbiscan.suppressions.json"
        suppressions.write_text(json.dumps({"suppressions": [{
            "rule_id": "CUSTOM_MEASURE_PREFIX",
            "location": "Measure: TotalSales",
            "reason": "Legacy name",
        }]}), encoding="utf-8")
        result = ScanService.execute_scan(
            FIXTURE, config=config_with(RULE), suppressions_path=tmp_path,
        )
        issue = next(i for i in custom_issues(result, "CUSTOM_MEASURE_PREFIX") if i.location == "Measure: TotalSales")
        assert issue.suppressed

    def test_a_project_config_file_is_picked_up(self, tmp_path):
        config_file = tmp_path / "team.config.json"
        config_file.write_text(json.dumps(config_with(RULE)), encoding="utf-8")
        result = ScanService.execute_scan(FIXTURE, config_path=config_file)
        assert custom_issues(result, "CUSTOM_MEASURE_PREFIX")
