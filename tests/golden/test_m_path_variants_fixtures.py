"""Golden fixture contract test: which Power Query sources count as machine-specific.

M_HARDCODED_DATA_SOURCE (a path that exists on one machine):
  OtherDrive (D:\\...), ForwardSlash (Z:/...), MacVolume (/Volumes/...)
M_LOCAL_OR_NETWORK_SOURCE (a network share or a database server on this machine):
  NetworkShare (\\\\server\\share), LocalSql (localhost), LocalInstance (.\\SQLEXPRESS),
  LocalPort (127.0.0.1:5432)

Controls that neither rule may flag: Cloud and SharePoint URLs, ParamPath (a parameter plus a
file name), ProdSql, LookalikeSql (a host that only starts with "localhost"), BareDrive
(a lone "C:\\" with nothing after it) and TimeFormat (a "h:mm" format).
"""
from pathlib import Path

import pytest

from pbiscan.remediation.engine import RemediationEngine
from pbiscan.service import ScanService

FIXTURE = Path(__file__).parent / "test_m_path_variants"

HARDCODED = {"OtherDrive", "ForwardSlash", "MacVolume"}
LOCAL_OR_NETWORK = {"NetworkShare", "LocalSql", "LocalInstance", "LocalPort"}


@pytest.fixture(scope="module")
def result():
    return ScanService.execute_scan(FIXTURE)


def tables_flagged_by(result, rule_id: str) -> set[str]:
    return {i.location.removeprefix("Table: ") for i in result.issues if i.rule_id == rule_id}


def test_machine_specific_paths_are_flagged_on_any_drive(result):
    assert tables_flagged_by(result, "M_HARDCODED_DATA_SOURCE") == HARDCODED


def test_network_shares_and_local_servers_are_flagged_by_their_own_rule(result):
    assert tables_flagged_by(result, "M_LOCAL_OR_NETWORK_SOURCE") == LOCAL_OR_NETWORK


def test_the_two_rules_never_flag_the_same_table(result):
    both = tables_flagged_by(result, "M_HARDCODED_DATA_SOURCE") & tables_flagged_by(
        result, "M_LOCAL_OR_NETWORK_SOURCE"
    )
    assert both == set()


def test_evidence_names_what_was_found(result):
    evidence = {
        i.location.removeprefix("Table: "): i.evidence
        for i in result.issues
        if i.rule_id in ("M_HARDCODED_DATA_SOURCE", "M_LOCAL_OR_NETWORK_SOURCE")
    }
    assert "fileserver" in evidence["NetworkShare"]
    assert "localhost" in evidence["LocalSql"]
    assert "SQLEXPRESS" in evidence["LocalInstance"]
    assert "127.0.0.1" in evidence["LocalPort"]


def test_the_fixer_does_not_touch_paths_it_was_not_built_for(result):
    """The fixer only rewrites paths under a user-profile folder. A flagged D:, Z: or /Volumes path
    must get no patch (and no crash), and the files must stay unchanged."""
    before = {p: p.read_bytes() for p in FIXTURE.rglob("*") if p.is_file()}
    plan = RemediationEngine.plan(FIXTURE, ScanService.execute_scan(FIXTURE))
    datasource_patches = [p for p in plan.patches if p.rule_id == "M_HARDCODED_DATA_SOURCE"]
    assert datasource_patches == []
    assert {p: p.read_bytes() for p in FIXTURE.rglob("*") if p.is_file()} == before
