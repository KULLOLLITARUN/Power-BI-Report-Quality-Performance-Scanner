"""Golden fixture contract test for MODEL_ONE_TO_ONE_RELATIONSHIP.

True positive: Customer.Id to CustomerProfile.CustomerId, declared one-to-one.
Control that must stay quiet: the ordinary many-to-one Sales.CustomerId to Customer.Id.
"""
from pathlib import Path

import pytest

from pbiscan.service import ScanService

FIXTURE = Path(__file__).parent / "test_one_to_one_relationship"


@pytest.fixture(scope="module")
def result():
    return ScanService.execute_scan(FIXTURE)


def test_only_the_one_to_one_relationship_is_flagged(result):
    flagged = [i.location for i in result.issues if i.rule_id == "MODEL_ONE_TO_ONE_RELATIONSHIP"]
    assert flagged == ["Customer[Id] \u2192 CustomerProfile[CustomerId]"]


def test_evidence_names_the_cardinality(result):
    issue = next(i for i in result.issues if i.rule_id == "MODEL_ONE_TO_ONE_RELATIONSHIP")
    assert "cardinality=oneToOne" in issue.evidence
