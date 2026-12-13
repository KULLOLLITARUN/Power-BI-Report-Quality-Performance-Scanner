"""Golden fixture contract test for DAX_IFERROR_USAGE.

True positives: RiskyShare (IFERROR) and RiskyCheck (ISERROR).
Controls that must stay quiet: SafeShare (DIVIDE), Quoted (the call sits in a text literal
and in a measure name) and Commented (the call is in a comment).
"""
from pathlib import Path

import pytest

from pbiscan.service import ScanService

FIXTURE = Path(__file__).parent / "test_iferror_usage"


@pytest.fixture(scope="module")
def result():
    return ScanService.execute_scan(FIXTURE)


def test_only_measures_that_call_the_functions_are_flagged(result):
    flagged = {i.location for i in result.issues if i.rule_id == "DAX_IFERROR_USAGE"}
    assert flagged == {"Measure: RiskyShare", "Measure: RiskyCheck"}


def test_evidence_names_the_function(result):
    evidence = {i.location: i.evidence for i in result.issues if i.rule_id == "DAX_IFERROR_USAGE"}
    assert "IFERROR" in evidence["Measure: RiskyShare"]
    assert "ISERROR" in evidence["Measure: RiskyCheck"]
