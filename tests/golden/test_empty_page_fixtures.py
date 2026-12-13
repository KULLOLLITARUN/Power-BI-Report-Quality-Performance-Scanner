"""Golden fixture contract test for REPORT_EMPTY_PAGE.

True positive: 'Blank page' (visible, no visuals).
Controls that must stay quiet: 'Page 1' (has a visual) and 'Tooltip page' (hidden).
"""
from pathlib import Path

import pytest

from pbiscan.service import ScanService

FIXTURE = Path(__file__).parent / "test_empty_page"


@pytest.fixture(scope="module")
def result():
    return ScanService.execute_scan(FIXTURE)


def test_only_the_visible_empty_page_is_flagged(result):
    flagged = [i.location for i in result.issues if i.rule_id == "REPORT_EMPTY_PAGE"]
    assert flagged == ["Page: Blank page"]


def test_evidence_names_the_page(result):
    issue = next(i for i in result.issues if i.rule_id == "REPORT_EMPTY_PAGE")
    assert "Blank page" in issue.evidence
