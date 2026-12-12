"""Golden fixture contract test: a column that shares a measure's name is not a use of that measure.

`Dim[Margin]` and `Dim[Rate]` are columns of the Dim table. The measures `Margin` and `Rate`
live in Sales and are used nowhere. Matching on the bare name made `TotalSales` look like it
used them, so they were reported as used and their lineage was wrong.

Control: `Base` is read by `TotalSales` as the unqualified `[Base]`, so it stays used.
"""
from pathlib import Path

import pytest

from pbiscan.service import ScanService

FIXTURE = Path(__file__).parent / "test_measure_column_name_collision"


@pytest.fixture(scope="module")
def result():
    return ScanService.execute_scan(FIXTURE)


def test_measures_that_only_share_a_name_with_a_column_are_unused(result):
    unused = {i.location for i in result.issues if i.rule_id == "DAX_UNUSED_MEASURE"}
    assert unused == {"Measure: Margin", "Measure: Rate"}


def test_unqualified_reference_still_counts_as_use(result):
    refs = result.report.dax_graph.references("TotalSales")
    assert "Base" in refs
    assert not refs & {"Margin", "Rate"}
