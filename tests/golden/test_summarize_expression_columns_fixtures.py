"""Golden fixture contract test for DAX_SUMMARIZE_EXPRESSION_COLUMNS.

True positives: OneColumn (SUMMARIZE adds one column) and TwoColumns (adds two).
Controls that must stay quiet: GroupOnly (no extra columns), AddColumns (ADDCOLUMNS around
SUMMARIZE), Subtotals (ROLLUP and ISSUBTOTAL), ByColumns (SUMMARIZECOLUMNS), Commented (a comment)
and Quoted (a text literal and a measure name).
"""
from pathlib import Path

import pytest

from pbiscan.service import ScanService

FIXTURE = Path(__file__).parent / "test_summarize_expression_columns"


@pytest.fixture(scope="module")
def result():
    return ScanService.execute_scan(FIXTURE)


def test_only_measures_that_add_columns_in_summarize_are_flagged(result):
    flagged = {i.location for i in result.issues if i.rule_id == "DAX_SUMMARIZE_EXPRESSION_COLUMNS"}
    assert flagged == {"Measure: OneColumn", "Measure: TwoColumns"}


def test_evidence_counts_the_added_columns(result):
    evidence = {i.location: i.evidence for i in result.issues if i.rule_id == "DAX_SUMMARIZE_EXPRESSION_COLUMNS"}
    assert "adds 1 column(s)" in evidence["Measure: OneColumn"]
    assert "adds 2 column(s)" in evidence["Measure: TwoColumns"]
