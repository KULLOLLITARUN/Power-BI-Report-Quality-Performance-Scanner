"""Golden fixture contract test for MODEL_UNUSED_INACTIVE_RELATIONSHIP.

True positive: Sales.DueDate to Calendar.Date, inactive, and no USERELATIONSHIP() names it.
Controls that must stay quiet: Sales.OrderDate (active), Sales.ShipDate (inactive but the Shipped
measure activates it) and Sales.CustomerId to Customer.Id (inactive, activated with the columns in
the other order, a quoted table name and a line break inside the call) and Sales.OrderDate to the
auto-generated LocalDateTable_0001 (inactive, but managed by Power BI).
"""
from pathlib import Path

import pytest

from pbiscan.service import ScanService

FIXTURE = Path(__file__).parent / "test_unused_inactive_relationship"


@pytest.fixture(scope="module")
def result():
    return ScanService.execute_scan(FIXTURE)


def test_only_the_relationship_nothing_activates_is_flagged(result):
    flagged = [i.location for i in result.issues if i.rule_id == "MODEL_UNUSED_INACTIVE_RELATIONSHIP"]
    assert flagged == ["Sales[DueDate] \u2192 Calendar[Date]"]


def test_evidence_says_what_is_missing(result):
    issue = next(i for i in result.issues if i.rule_id == "MODEL_UNUSED_INACTIVE_RELATIONSHIP")
    assert "inactive" in issue.evidence and "USERELATIONSHIP" in issue.evidence
