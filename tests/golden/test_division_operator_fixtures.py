"""Golden fixture contract test for DAX_DIVISION_OPERATOR.

True positives: RiskyRatio (one division by a column total) and RiskyTwice (two).
Controls that must stay quiet: Percent, Fixed and Scientific (the divisor is a plain number,
including 1e6), Guarded (DIVIDE), Commented (the / is in a comment) and Quoted (the / is in a
text literal and in a measure name).
"""
from pathlib import Path

import pytest

from pbiscan.service import ScanService

FIXTURE = Path(__file__).parent / "test_division_operator"


@pytest.fixture(scope="module")
def result():
    return ScanService.execute_scan(FIXTURE)


def test_only_unsafe_divisions_are_flagged(result):
    flagged = {i.location for i in result.issues if i.rule_id == "DAX_DIVISION_OPERATOR"}
    assert flagged == {"Measure: RiskyRatio", "Measure: RiskyTwice"}


def test_evidence_counts_the_divisions(result):
    evidence = {i.location: i.evidence for i in result.issues if i.rule_id == "DAX_DIVISION_OPERATOR"}
    assert "1 division(s)" in evidence["Measure: RiskyRatio"]
    assert "2 division(s)" in evidence["Measure: RiskyTwice"]
