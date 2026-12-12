"""Golden fixture contract test: objects that share a name must stay separate nodes in the DAX graph.

Case B, a calculated column and a measure with the same name in different tables:
  Dim[Margin] is a calculated column and Fact[Margin] is a measure. Total reads `Fact[Margin]`,
  so the measure is used. The column used to overwrite the measure's graph node, which dropped
  that edge and reported the used measure as unused.

Case A, two calculated columns with the same name in different tables:
  T1[Code] reads the measure Base and T2[Code] reads the measure Other. They used to merge into
  one node, so each column looked as if it read both measures. UsesT1 (shown in a visual) reads
  T1[Code], so Base is used; nothing reads T2[Code], so Other is only read by an unused column.

Control: Orphan is read by nothing and is still reported and still removable.
"""
from pathlib import Path

import pytest

from pbiscan.remediation.engine import RemediationEngine
from pbiscan.service import ScanService

FIXTURE = Path(__file__).parent / "test_graph_name_collisions"


@pytest.fixture(scope="module")
def result():
    return ScanService.execute_scan(FIXTURE)


def test_only_the_really_unused_measures_are_reported(result):
    unused = {i.location for i in result.issues if i.rule_id == "DAX_UNUSED_MEASURE"}
    assert unused == {"Measure: Orphan", "Measure: Other"}


def test_a_measure_survives_a_calculated_column_of_the_same_name(result):
    graph = result.report.dax_graph
    assert graph.nodes["Margin"].kind == "measure"
    assert graph.nodes["Margin"].table == "Fact"
    assert graph.nodes["Dim[Margin]"].kind == "calculated_column"
    assert graph.references("Total") == {"Margin"}


def test_calculated_columns_with_the_same_name_stay_separate(result):
    graph = result.report.dax_graph
    assert graph.nodes["T1[Code]"].table == "T1"
    assert graph.nodes["T2[Code]"].table == "T2"
    assert graph.references("T1[Code]") == {"Base"}
    assert graph.references("T2[Code]") == {"Other"}
    assert graph.references("UsesT1") == {"T1[Code]"}


def test_the_exported_graph_names_each_node_once_and_its_edges_resolve(result):
    graph = result.to_dict()["dax_graph"]
    names = [n["name"] for n in graph["nodes"]]
    assert len(names) == len(set(names))
    assert {"Margin", "Dim[Margin]", "T1[Code]", "T2[Code]"} <= set(names)
    for edge in graph["edges"]:
        assert edge["source"] in names and edge["target"] in names


def test_only_the_orphan_can_be_removed_automatically(result):
    """Deleting Other would break T2[Code], which reads it; Margin and Base are in use."""
    plan = RemediationEngine.plan(FIXTURE, result)
    offered = {p.patch_id for p in plan.patches if p.rule_id == "DAX_UNUSED_MEASURE"}
    assert {pid.split("-")[2] for pid in offered} == {"Orphan"}
