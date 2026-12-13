"""Golden fixture contract test for DAX_HASONEVALUE_VALUES.

True positives: PickRegion (HASONEVALUE then VALUES on Sales[Region]) and PickSpaced (the same
with DISTINCT and extra spaces in the column reference).
Controls that must stay quiet: Selected (SELECTEDVALUE), OtherColumn (VALUES reads a different
column than HASONEVALUE tests), Commented (a comment) and Quoted (a text literal).
"""
from pathlib import Path

import pytest

from pbiscan.service import ScanService

FIXTURE = Path(__file__).parent / "test_hasonevalue_values"


@pytest.fixture(scope="module")
def result():
    return ScanService.execute_scan(FIXTURE)


def test_only_matching_pairs_are_flagged(result):
    flagged = {i.location for i in result.issues if i.rule_id == "DAX_HASONEVALUE_VALUES"}
    assert flagged == {"Measure: PickRegion", "Measure: PickSpaced"}


def test_evidence_names_the_column(result):
    evidence = {i.location: i.evidence for i in result.issues if i.rule_id == "DAX_HASONEVALUE_VALUES"}
    assert "Sales[Region]" in evidence["Measure: PickRegion"]
    assert "Sales[Product]" in evidence["Measure: PickSpaced"]
