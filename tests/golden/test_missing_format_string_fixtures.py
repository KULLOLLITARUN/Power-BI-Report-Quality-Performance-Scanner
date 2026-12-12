"""Golden fixture contract test for DAX_MISSING_FORMAT_STRING.

True positives, in the Sales table: Plain, RowCount and AndLogic (`&&` is logical AND, not
text concatenation).
Controls that must stay quiet: Formatted (has a format string), Dynamic (formatStringDefinition),
HiddenHelper (hidden), Label, Joined, FormatCall and BranchText (they return text), and the Targets table,
whose only measure is formatted.
"""
from pathlib import Path

import pytest

from pbiscan.service import ScanService

FIXTURE = Path(__file__).parent / "test_missing_format_string"


@pytest.fixture(scope="module")
def result():
    return ScanService.execute_scan(FIXTURE)


def flagged(result):
    return [i for i in result.issues if i.rule_id == "DAX_MISSING_FORMAT_STRING"]


def test_one_finding_for_the_table_with_unformatted_measures(result):
    assert [i.location for i in flagged(result)] == ["Table: Sales"]


def test_it_names_exactly_the_unformatted_visible_numeric_measures(result):
    (issue,) = flagged(result)
    for name in ("Plain", "RowCount", "AndLogic"):
        assert f"'{name}'" in issue.evidence
    for name in ("Formatted", "Dynamic", "HiddenHelper", "Label", "Joined", "FormatCall", "BranchText"):
        assert f"'{name}'" not in issue.evidence
    assert "3 visible measure(s)" in issue.evidence


def test_a_dynamic_format_string_still_counts_as_dax_for_usage(result):
    # The format string stays in the measure's DAX; recording it must not remove it.
    dynamic = next(m for m in result.report.dax.measures if m.name == "Dynamic")
    assert dynamic.dynamic_format
    assert "formatStringDefinition" in dynamic.expression
