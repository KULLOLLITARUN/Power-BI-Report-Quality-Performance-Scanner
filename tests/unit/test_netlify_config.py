"""netlify.toml must stay valid, and what it points at must ship.

A redirect with no `to` target is rejected by Netlify ("1 invalid redirect rule") and never takes
effect; the 404 rule for /api/* sat like that unnoticed. netlify.toml is read as text because
tomllib only exists from Python 3.11 and the project supports 3.10.
"""
from __future__ import annotations

import re
from pathlib import Path

REPO_ROOT = Path(__file__).parent.parent.parent
NETLIFY = (REPO_ROOT / "netlify.toml").read_text(encoding="utf-8")
DIST = REPO_ROOT / "pbiscan" / "studio" / "dist"


def redirect_blocks() -> list[dict[str, str]]:
    """Each [[redirects]] table as {key: value}, values without quotes."""
    blocks: list[dict[str, str]] = []
    for chunk in re.split(r"^\[\[redirects\]\]\s*$", NETLIFY, flags=re.MULTILINE)[1:]:
        body = re.split(r"^\[", chunk, maxsplit=1, flags=re.MULTILINE)[0]
        pairs = re.findall(r'^\s*(\w+)\s*=\s*"?([^"\n]+?)"?\s*$', body, flags=re.MULTILINE)
        blocks.append(dict(pairs))
    return blocks


def test_there_are_redirect_rules_to_check():
    assert len(redirect_blocks()) >= 2


def test_every_redirect_has_a_from_a_to_and_a_status():
    for block in redirect_blocks():
        assert {"from", "to", "status"} <= set(block), f"incomplete redirect rule: {block}"


def test_every_redirect_target_is_a_file_that_ships_in_the_build():
    """Netlify publishes pbiscan/studio/dist, so a target missing from it is a dead rule."""
    for block in redirect_blocks():
        target = block["to"].lstrip("/")
        assert (DIST / target).is_file(), f"{block['to']} is not in pbiscan/studio/dist"


def test_the_api_path_answers_404_and_is_not_swallowed_by_the_spa_fallback():
    blocks = redirect_blocks()
    api = next(i for i, b in enumerate(blocks) if b["from"] == "/api/*")
    fallback = next(i for i, b in enumerate(blocks) if b["from"] == "/*")
    assert blocks[api]["status"] == "404"
    assert blocks[api].get("force") == "true"
    assert api < fallback, "Netlify applies redirects in order; /api/* must come before the /* fallback"
