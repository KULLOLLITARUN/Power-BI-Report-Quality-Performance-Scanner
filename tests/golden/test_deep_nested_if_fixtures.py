"""Golden fixture contract test for DAX_DEEP_NESTED_IF.

True positives: DeepTier (IF nested 4 deep) and DeeperTier (5 deep).
Controls that must stay quiet: ThreeLevels (3 deep, under the threshold), Siblings (IF branches
side by side reach 3), FlatSwitch (SWITCH), Commented (the IFs are in a comment) and Quoted
(the IFs are in a text literal and in a measure name).
"""
from pathlib import Path

import pytest

from pbiscan.service import ScanService

FIXTURE = Path(__file__).parent / "test_deep_nested_if"


@pytest.fixture(scope="module")
def result():
    return ScanService.execute_scan(FIXTURE)


def test_only_deeply_nested_measures_are_flagged(result):
    flagged = {i.location for i in result.issues if i.rule_id == "DAX_DEEP_NESTED_IF"}
    assert flagged == {"Measure: DeepTier", "Measure: DeeperTier"}


def test_evidence_states_the_depth(result):
    evidence = {i.location: i.evidence for i in result.issues if i.rule_id == "DAX_DEEP_NESTED_IF"}
    assert "nested 4 levels deep" in evidence["Measure: DeepTier"]
    assert "nested 5 levels deep" in evidence["Measure: DeeperTier"]
