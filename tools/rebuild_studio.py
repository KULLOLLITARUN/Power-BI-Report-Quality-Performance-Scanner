"""Rebuild the committed Studio bundle (pbiscan/studio/dist) from studio-ui and stage it.

pbiscan/studio/dist is generated, and its files are named by content hash, so two branches that
both change the Studio always conflict there. Never merge those files by hand. After merging or
rebasing onto main, run this instead:

    python tools/rebuild_studio.py

It type-checks and builds studio-ui, then stages the result, which also marks any conflicted
dist files as resolved. If a merge is in progress, finish it with `git commit`.

Node is run directly (not through npm/npx) because npm's binary lookup breaks when the repository
path contains an `&`.
"""
from __future__ import annotations

import argparse
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
UI = ROOT / "studio-ui"
DIST = "pbiscan/studio/dist"


def outside_dist(paths: list[str]) -> list[str]:
    """The paths that are not part of the generated bundle (and so need a human)."""
    prefix = DIST + "/"
    return [p for p in paths if p != DIST and not p.replace("\\", "/").startswith(prefix)]


def _run(cmd: list[str], cwd: Path) -> None:
    print("$", " ".join(cmd), flush=True)
    subprocess.run(cmd, cwd=cwd, check=True)


def _git(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True, check=False)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Rebuild and stage pbiscan/studio/dist from studio-ui.")
    parser.add_argument("--no-stage", action="store_true", help="build only; do not run `git add`")
    args = parser.parse_args(argv)

    # Source conflicts come first: building from files with conflict markers only produces errors.
    source_conflicts = outside_dist(_git("diff", "--name-only", "--diff-filter=U").stdout.split())
    if source_conflicts:
        print("Resolve these conflicts first (edit the file, then `git add` it), then run this again.", file=sys.stderr)
        print("The generated files under pbiscan/studio/dist need no manual fixing.", file=sys.stderr)
        for path in source_conflicts:
            print(f"  {path}", file=sys.stderr)
        return 1

    if shutil.which("node") is None:
        print("Node is not installed. Install Node 20 or newer, then run this again.", file=sys.stderr)
        return 1
    if not (UI / "node_modules").exists():
        npm = shutil.which("npm")
        if npm is None:
            print("studio-ui/node_modules is missing and npm was not found.", file=sys.stderr)
            return 1
        _run([npm, "ci"], UI)

    _run(["node", "node_modules/typescript/bin/tsc", "--noEmit", "-p", "."], UI)
    _run(["node", "node_modules/vite/bin/vite.js", "build"], UI)

    if args.no_stage:
        print(f"Built {DIST}. Not staged (--no-stage).")
        return 0

    if _git("add", "-A", "--", DIST).returncode != 0:
        print(f"`git add` failed for {DIST}.", file=sys.stderr)
        return 1

    left = outside_dist(_git("diff", "--name-only", "--diff-filter=U").stdout.split())
    if left:
        print("The bundle is rebuilt and staged, but these files still have conflicts. Fix them yourself:", file=sys.stderr)
        for path in left:
            print(f"  {path}", file=sys.stderr)
        return 1

    merging = _git("rev-parse", "-q", "--verify", "MERGE_HEAD").returncode == 0
    print(f"Rebuilt and staged {DIST}.", "Finish the merge with `git commit`." if merging else "Commit it with your change.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
