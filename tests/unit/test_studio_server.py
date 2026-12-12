"""Unit, integration, and hardening tests for pbiscan Studio FastAPI server endpoints."""

from pbiscan.rules.catalog import RULES_BY_ID
from pathlib import Path
import json
import os
from unittest import mock
import pytest
from fastapi.testclient import TestClient
from pbiscan import __version__
from pbiscan.server import STUDIO_TOKEN, TOKEN_HEADER, app

TOKEN_HEADERS = {TOKEN_HEADER: STUDIO_TOKEN}

GOLDEN_DIR = Path(__file__).parent.parent / "golden"


class TestStudioServerApi:
    """Comprehensive test suite for FastAPI backend endpoints & hardening contracts."""

    @pytest.fixture
    def client(self):
        return TestClient(app, base_url="http://127.0.0.1", headers=TOKEN_HEADERS)

    def test_health_check(self, client):
        response = client.get("/api/health")
        assert response.status_code == 200
        data = response.json()
        assert data["status"] == "ok"
        assert data["service"] == "pbiscan-studio"
        assert data["version"] == __version__

    def test_scan_project_golden_fixture(self, client):
        fixture_path = str(GOLDEN_DIR / "test_calc_group_variants")
        response = client.post("/api/scan", json={"path": fixture_path})
        assert response.status_code == 200
        data = response.json()

        assert "scores" in data
        assert "findings" in data
        assert "tables" in data
        assert "relationships" in data
        assert "measures" in data
        assert "pages" in data
        assert "semantic_references" in data
        assert "dax_graph" in data

        # Check semantic reference payload
        sem_refs = data["semantic_references"]
        assert sem_refs["total_count"] >= 1
        assert "ActualSales" in sem_refs["active_roots"]

        # Check DAX graph DAG payload
        dax_graph = data["dax_graph"]
        assert "nodes" in dax_graph
        assert "edges" in dax_graph
        assert "has_cycles" in dax_graph

    def test_scan_nonexistent_path_returns_404(self, client):
        response = client.post("/api/scan", json={"path": "non_existent_folder_12345"})
        assert response.status_code == 404
        assert "Path does not exist" in response.json()["detail"]

    def test_browse_filesystem(self, client):
        response = client.post("/api/browse", json={"path": str(GOLDEN_DIR)})
        assert response.status_code == 200
        data = response.json()
        assert "current_path" in data
        assert "pbip_projects" in data
        assert len(data["pbip_projects"]) >= 1

    def test_serve_spa_index_page(self, client):
        response = client.get("/")
        assert response.status_code == 200
        assert "pbiscan Studio" in response.text
        assert 'id="root"' in response.text

    def test_spa_client_routing_fallback(self, client):
        """SPA fallback should serve index.html for virtual frontend routes."""
        for route in ("/overview", "/findings", "/dax-dag", "/model", "/sem-refs", "/canvas"):
            response = client.get(route)
            assert response.status_code == 200
            assert "pbiscan Studio" in response.text
            assert 'id="root"' in response.text

    def test_export_endpoints(self, client):
        fixture_path = str(GOLDEN_DIR / "test_calc_group_variants")

        # 1. HTML export
        resp_html = client.post("/api/export", json={"project_path": fixture_path, "format": "html"})
        assert resp_html.status_code == 200
        assert "<!DOCTYPE html>" in resp_html.json()["content"]

        # 2. SARIF export
        resp_sarif = client.post("/api/export", json={"project_path": fixture_path, "format": "sarif"})
        assert resp_sarif.status_code == 200
        assert "2.1.0" in resp_sarif.json()["content"]

        # 3. JUnit export
        resp_junit = client.post("/api/export", json={"project_path": fixture_path, "format": "junit"})
        assert resp_junit.status_code == 200
        assert "<testsuites" in resp_junit.json()["content"]

        # 4. JSON export
        resp_json = client.post("/api/export", json={"project_path": fixture_path, "format": "json"})
        assert resp_json.status_code == 200
        assert "scores" in resp_json.json()["content"]

    def test_export_and_scan_parity(self, client):
        """Ensure /api/scan and /api/export generate exact finding counts and scores."""
        fixture_path = str(GOLDEN_DIR / "test_m_hardcoded_datasource")
        scan_res = client.post("/api/scan", json={"path": fixture_path}).json()
        export_res = client.post("/api/export", json={"project_path": fixture_path, "format": "json"}).json()
        export_data = json.loads(export_res["content"])

        assert len(scan_res["findings"]) == len(export_data["findings"])
        assert scan_res["scores"]["overall"] == export_data["scores"]["overall"]

    def test_export_nonexistent_path_returns_404(self, client):
        response = client.post("/api/export", json={"project_path": "invalid_path_404", "format": "html"})
        assert response.status_code == 404

    def test_suppress_endpoint_and_lifecycle(self, client):
        fixture_path = GOLDEN_DIR / "test_unusedmeasure"
        # First scan without suppression to get exact finding
        scan_before = client.post("/api/scan", json={"path": str(fixture_path)}).json()
        assert len(scan_before["findings"]) >= 1
        target_f = scan_before["findings"][0]

        supp_file = fixture_path / "pbiscan.suppressions.json"
        if supp_file.exists():
            supp_file.unlink()

        try:
            # 1. Add suppression using exact rule_id and location from finding
            resp = client.post("/api/suppress", json={
                "project_path": str(fixture_path),
                "rule_id": target_f["rule_id"],
                "location": target_f["location"],
                "reason": "Test studio suppression"
            })
            assert resp.status_code == 200
            assert resp.json()["status"] == "ok"
            assert supp_file.exists()

            # 2. Rescan and verify suppression applied
            scan_after = client.post("/api/scan", json={"path": str(fixture_path)}).json()
            suppressed_findings = [f for f in scan_after["findings"] if f.get("suppressed")]
            assert len(suppressed_findings) >= 1
            assert suppressed_findings[0]["rule_id"] == target_f["rule_id"]
        finally:
            if supp_file.exists():
                supp_file.unlink()

    def test_suppress_nonexistent_path_returns_404(self, client):
        response = client.post("/api/suppress", json={
            "project_path": "invalid_path_404",
            "rule_id": "TEST_RULE",
            "location": "Loc"
        })
        assert response.status_code == 404

    def test_studio_diff_api_success(self, client):
        fixture = str(GOLDEN_DIR / "test_calc_group_variants")
        resp = client.post("/api/diff", json={
            "baseline_path": fixture,
            "current_path": fixture,
            "fail_on_regression": False,
        })
        assert resp.status_code == 200
        data = resp.json()
        assert "score_drift" in data
        assert "transitions" in data
        assert "counts" in data
        assert "quality_gate" in data
        assert data["counts"]["new"] == 0
        assert data["counts"]["resolved"] == 0
        assert data["quality_gate"]["passed"] is True

    def test_studio_diff_api_with_quality_gate_policy(self, client):
        fixture1 = str(GOLDEN_DIR / "test_calc_group_variants")
        fixture2 = str(GOLDEN_DIR / "test_field_parameter_variants")
        resp = client.post("/api/diff", json={
            "baseline_path": fixture1,
            "current_path": fixture2,
            "fail_on_regression": True,
            "fail_on_new": "CRITICAL",
        })
        assert resp.status_code == 200
        data = resp.json()
        assert "score_drift" in data
        assert data["quality_gate"]["passed"] is False  # Regressed score

    def test_studio_diff_api_missing_paths_returns_404(self, client):
        resp_base = client.post("/api/diff", json={
            "baseline_path": "nonexistent_base_404",
            "current_path": str(GOLDEN_DIR / "test_calc_group_variants"),
        })
        assert resp_base.status_code == 404

        resp_curr = client.post("/api/diff", json={
            "baseline_path": str(GOLDEN_DIR / "test_calc_group_variants"),
            "current_path": "nonexistent_curr_404",
        })
        assert resp_curr.status_code == 404

    def test_studio_diff_never_returns_demo_fallback(self, client):
        resp = client.post("/api/diff", json={
            "baseline_path": "sample_bananas_nonexistent",
            "current_path": "sample_enterprise_nonexistent",
        })
        assert resp.status_code == 404
        assert resp.json().get("detail") is not None

    def test_studio_remediation_plan_api(self, client):
        fixture = str(GOLDEN_DIR / "test_bidirectional")
        resp = client.post("/api/remediation/plan", json={"project_path": fixture})
        assert resp.status_code == 200
        data = resp.json()
        assert "plan" in data
        assert "validation" in data
        assert len(data["plan"]["patches"]) == 1
        assert data["validation"]["accepted"] is True

    def test_studio_remediation_apply_and_history_lifecycle(self, client, tmp_path):
        import shutil
        model_dir = tmp_path / "test_remediation_studio"
        shutil.copytree(GOLDEN_DIR / "test_bidirectional", model_dir)

        # 1. Plan
        plan_resp = client.post("/api/remediation/plan", json={"project_path": str(model_dir)})
        assert plan_resp.status_code == 200
        patch_id = plan_resp.json()["plan"]["patches"][0]["patch_id"]

        # 2. Apply
        apply_resp = client.post("/api/remediation/apply", json={
            "project_path": str(model_dir),
            "patch_ids": [patch_id],
            "backup": True,
        })
        assert apply_resp.status_code == 200
        apply_data = apply_resp.json()
        assert apply_data["success"] is True
        manifest_id = apply_data["manifest"]["manifest_id"]

        # 3. History
        hist_resp = client.get(f"/api/remediation/history?project_path={model_dir}")
        assert hist_resp.status_code == 200
        history = hist_resp.json()["history"]
        assert len(history) >= 1
        assert history[0]["manifest_id"] == manifest_id

        # 4. Manifest Detail
        man_resp = client.get(f"/api/remediation/manifest/{manifest_id}?project_path={model_dir}")
        assert man_resp.status_code == 200
        assert man_resp.json()["manifest_id"] == manifest_id
        assert man_resp.json()["decision"] == "ACCEPTED"


class TestAgentMcpIntegrationApi:
    """Studio UI's informational 'Agent / MCP' tab endpoints. Must never require
    the optional `mcp` extra to respond — only /api/mcp/tools's live-introspection
    path uses it, with a static fallback otherwise."""

    @pytest.fixture
    def client(self):
        return TestClient(app, base_url="http://127.0.0.1", headers=TOKEN_HEADERS)

    def test_mcp_status_reports_environment(self, client):
        resp = client.get("/api/mcp/status")
        assert resp.status_code == 200
        data = resp.json()
        assert isinstance(data["mcp_installed"], bool)
        assert data["server_command"] == "pbiscan"
        assert data["server_args"] == ["mcp"]
        assert data["python_executable"]

    def test_mcp_status_never_exposes_groq_key_material(self, client, monkeypatch):
        """The status endpoint must report only a boolean groq_configured flag —
        never any substring of the real GROQ_API_KEY value, even partially."""
        real_key = "gsk_supersecretvaluethatmustneverleak1234567890"
        monkeypatch.setenv("GROQ_API_KEY", real_key)
        resp = client.get("/api/mcp/status")
        assert resp.status_code == 200
        data = resp.json()
        assert data["groq_configured"] is True
        assert "groq_masked_key" not in data
        body_text = resp.text
        assert real_key not in body_text
        assert real_key[:6] not in body_text
        assert real_key[-4:] not in body_text

    def test_mcp_status_sees_groq_key_from_dotenv(self, client, monkeypatch, tmp_path):
        """Status must agree with the rewrite tool, which loads GROQ_API_KEY from .env."""
        import pbiscan.mcp.groq_client as groq_client

        (tmp_path / ".env").write_text("GROQ_API_KEY=from-dotenv\n", encoding="utf-8")
        monkeypatch.chdir(tmp_path)
        monkeypatch.setattr(groq_client, "_dotenv_loaded", False)

        # load_dotenv writes os.environ directly; patch.dict restores it afterwards
        with mock.patch.dict(os.environ):
            for var in ("GROQ_API_KEY", "GROQ_MODEL", "PBISCAN_DISABLE_DOTENV"):
                os.environ.pop(var, None)
            data = client.get("/api/mcp/status").json()
        assert data["groq_configured"] is True
        assert data["groq_model"] == groq_client.DEFAULT_GROQ_MODEL

    def test_mcp_tools_matches_real_server_classification(self, client):
        resp = client.get("/api/mcp/tools")
        assert resp.status_code == 200
        data = resp.json()
        assert len(data["tools"]) == 8

        tool_map = {t["name"]: t for t in data["tools"]}
        for name in ("scan_model", "diff_models", "get_measure_lineage", "plan_remediation", "list_suppressions", "suggest_dax_rewrite"):
            assert tool_map[name]["read_only"] is True
            assert tool_map[name]["destructive"] is False
        for name in ("apply_remediation", "add_suppression"):
            assert tool_map[name]["read_only"] is False
            assert tool_map[name]["destructive"] is True

    def test_mcp_config_snippets_endpoint_removed(self, client):
        """Multi-host (Claude/Cursor/VS Code) config-snippet material was removed
        by explicit user decision — pbiscan's Agent/MCP surface is Groq-only.
        The route falls through to the SPA catch-all rather than 404ing, so
        assert on content instead of status code."""
        resp = client.get("/api/mcp/config-snippets")
        assert resp.headers.get("content-type", "").startswith("text/html") or resp.status_code == 404
        assert b"claude_desktop" not in resp.content
        assert b"mcpServers" not in resp.content

    def test_mcp_rules_matches_static_catalog(self, client):
        resp = client.get("/api/mcp/rules")
        assert resp.status_code == 200
        data = resp.json()
        assert data["total_rules"] == len(RULES_BY_ID)
        assert "MODEL_BIDIRECTIONAL" in data["rules"]
        assert "DAX_UNUSED_MEASURE" in data["rules"]

    def test_mcp_tools_and_server_registry_never_disagree(self, client):
        """Regression guard for the exact drift class this whole feature exists
        to prevent: the Studio API's tool list must always match the real MCP
        server's actual registered + classified tool names."""
        from pbiscan.mcp.server import DESTRUCTIVE_TOOL_NAMES, READ_ONLY_TOOL_NAMES

        resp = client.get("/api/mcp/tools")
        api_names = {t["name"] for t in resp.json()["tools"]}
        assert api_names == set(READ_ONLY_TOOL_NAMES) | set(DESTRUCTIVE_TOOL_NAMES)


class TestStudioServerLocalSecurity:
    """Studio must not be reachable from other websites or leak files outside dist/."""

    @pytest.fixture
    def client(self):
        return TestClient(app, base_url="http://127.0.0.1:8000", headers=TOKEN_HEADERS)

    @pytest.mark.parametrize("path", [
        "/..%2F..%2F..%2Fpyproject.toml",
        "/%2e%2e/%2e%2e/%2e%2e/pyproject.toml",
        "/..%5C..%5C..%5Cpyproject.toml",
    ])
    def test_spa_route_blocks_path_traversal(self, client, path):
        response = client.get(path)
        assert "[build-system]" not in response.text
        assert response.status_code in (403, 404)

    def test_spa_static_asset_still_served(self, client):
        from pbiscan.server import STATIC_DIR
        asset = next((STATIC_DIR / "assets").glob("*.css"))
        response = client.get(f"/assets/{asset.name}")
        assert response.status_code == 200

    def test_foreign_origin_rejected(self, client):
        response = client.post(
            "/api/browse", json={"path": str(GOLDEN_DIR)},
            headers={"Origin": "https://evil.example"},
        )
        assert response.status_code == 403

    def test_null_origin_rejected(self, client):
        response = client.get("/api/health", headers={"Origin": "null"})
        assert response.status_code == 403

    def test_foreign_origin_preflight_not_allowed(self, client):
        response = client.options("/api/browse", headers={
            "Origin": "https://evil.example",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type",
        })
        assert response.headers.get("access-control-allow-origin") != "https://evil.example"

    def test_dns_rebinding_host_rejected(self):
        rebinding = TestClient(app, base_url="http://attacker.example:8000")
        assert rebinding.get("/api/health").status_code == 403

    @pytest.mark.parametrize("origin", ["http://127.0.0.1:8000", "http://localhost:5173"])
    def test_same_origin_and_vite_dev_origin_allowed(self, client, origin):
        response = client.get("/api/health", headers={"Origin": origin})
        assert response.status_code == 200

    def test_extra_allowed_host_from_env(self, monkeypatch):
        monkeypatch.setenv("PBISCAN_STUDIO_ALLOWED_HOSTS", "192.168.1.20")
        lan = TestClient(app, base_url="http://192.168.1.20:8000")
        assert lan.get("/api/health").status_code == 200


class TestStudioAccessToken:
    """Every /api/* route except /api/health needs the per-run token, so another
    local process (that can reach loopback but wasn't given the URL) can't drive
    Studio's filesystem and remediation endpoints."""

    @pytest.fixture
    def anonymous(self):
        return TestClient(app, base_url="http://127.0.0.1:8000")

    @pytest.mark.parametrize("method,path,body", [
        ("post", "/api/scan", {"path": str(GOLDEN_DIR / "test_unusedmeasure")}),
        ("post", "/api/browse", {"path": str(GOLDEN_DIR)}),
        ("post", "/api/export", {"project_path": str(GOLDEN_DIR / "test_unusedmeasure"), "format": "json"}),
        ("post", "/api/remediation/plan", {"project_path": str(GOLDEN_DIR / "test_unusedmeasure")}),
        ("post", "/api/remediation/apply", {"project_path": str(GOLDEN_DIR / "test_unusedmeasure")}),
        ("post", "/api/dax/rewrite", {"dax_expression": "1"}),
        ("get", "/api/remediation/history?project_path=.", None),
        ("get", "/api/mcp/status", None),
    ])
    def test_api_requires_token(self, anonymous, method, path, body):
        kwargs = {"json": body} if body is not None else {}
        response = getattr(anonymous, method)(path, **kwargs)
        assert response.status_code == 401
        assert "pbiscan studio" in response.json()["detail"]

    def test_wrong_token_rejected(self, anonymous):
        response = anonymous.post("/api/browse", json={}, headers={TOKEN_HEADER: STUDIO_TOKEN + "x"})
        assert response.status_code == 401

    def test_rejected_write_does_not_touch_disk(self, anonymous, tmp_path):
        response = anonymous.post("/api/suppress", json={
            "project_path": str(tmp_path), "rule_id": "DAX_UNUSED_MEASURE", "location": "Measure: X",
        })
        assert response.status_code == 401
        assert list(tmp_path.iterdir()) == []

    def test_health_and_spa_need_no_token(self, anonymous):
        assert anonymous.get("/api/health").status_code == 200
        assert anonymous.get("/").status_code == 200

    def test_token_header_allowed_in_dev_preflight(self, anonymous):
        response = anonymous.options("/api/scan", headers={
            "Origin": "http://localhost:5173",
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": f"content-type,{TOKEN_HEADER.lower()}",
        })
        assert response.status_code == 200
        assert TOKEN_HEADER.lower() in response.headers["access-control-allow-headers"].lower()

    def test_studio_command_opens_tokenized_url(self, monkeypatch, tmp_path):
        """The browser URL carries the server's token, and a path with '&' or '#'
        survives as one query value."""
        from click.testing import CliRunner

        from pbiscan import server
        from pbiscan.cli import main

        monkeypatch.delenv("PBISCAN_STUDIO_TOKEN", raising=False)
        monkeypatch.delenv("PBISCAN_STUDIO_ALLOWED_HOSTS", raising=False)
        monkeypatch.setattr(server, "STUDIO_TOKEN", server.STUDIO_TOKEN)  # restored after the test
        project = tmp_path / "R&D #1"
        project.mkdir()
        opened: list[str] = []
        with mock.patch("webbrowser.open", side_effect=opened.append), mock.patch("uvicorn.run"):
            result = CliRunner().invoke(main, ["studio", str(project)])
        assert result.exit_code == 0, result.output

        from urllib.parse import parse_qs, urlparse
        query = parse_qs(urlparse(opened[0]).query)
        assert query["token"] == [server.STUDIO_TOKEN]
        assert query["path"] == [str(project.resolve())]
        assert os.environ["PBISCAN_STUDIO_TOKEN"] == server.STUDIO_TOKEN


class TestNativeDialogErrors:
    """A failing file picker must not send exception text to the browser."""

    def test_dialog_failure_returns_short_message_and_logs_details(self, monkeypatch, caplog):
        import sys
        import types
        from pbiscan.server import _show_dialog_sync

        fake_tk = types.ModuleType("tkinter")

        def _broken_tk():
            raise RuntimeError(r"no display at C:\Users\someone\secret")

        fake_tk.Tk = _broken_tk  # type: ignore[attr-defined]
        fake_tk.filedialog = types.ModuleType("tkinter.filedialog")  # type: ignore[attr-defined]
        monkeypatch.setitem(sys.modules, "tkinter", fake_tk)
        monkeypatch.setitem(sys.modules, "tkinter.filedialog", fake_tk.filedialog)

        with caplog.at_level("ERROR", logger="pbiscan.server"):
            res = _show_dialog_sync("folder")

        assert res["canceled"] is True and res["path"] == ""
        assert "secret" not in res["error"]
        assert "Studio console" in res["error"]
        assert "no display" in caplog.text
