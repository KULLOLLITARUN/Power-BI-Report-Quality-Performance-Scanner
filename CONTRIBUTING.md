# Contributing to pbiscan

We welcome contributions to `pbiscan`, whether it's adding new rules, improving TMDL/PBIR parsing, or refining developer documentation.

---

## Architecture Principles

`pbiscan` relies on a few core design constraints to keep the scanner fast, predictable, and maintainable:

1. **Extraction Decoupling**: Rules in `pbiscan/rules/` only inspect the typed dataclasses in `pbiscan.canonical.model`. They must never import from or interact directly with `pbiscan.extraction`.
2. **Prose Separation**: Rule functions only perform detection logic and return `RuleFinding` instances with structural evidence. All user-facing explanations, impact descriptions, and fix recommendations belong in `pbiscan/engine/recommendations.py`.
3. **External Independence**: `pbiscan` operates strictly on local project files. It does not invoke runtime engines, external network endpoints, or cloud services.
4. **Config-Driven Weights**: Scoring penalties and thresholds are loaded from `rules.config.json` rather than hardcoded in rule definitions.

---

## Local Setup

```bash
# 1. Clone the repository
git clone https://github.com/KULLOLLITARUN/pbiscan.git
cd pbiscan

# 2. Set up virtual environment
python -m venv .venv
source .venv/bin/activate  # On Windows: .venv\Scripts\Activate.ps1

# 3. Install in editable mode with development dependencies
pip install -e ".[dev]"

# 4. Run tests
pytest
```

---

## Adding a New Rule

1. **Implement Detection Logic**:
   Add your check to the appropriate category module (`pbiscan/rules/model.py`, `dax.py`, or `report.py`):
   ```python
   def check_example_rule(report: CanonicalReport) -> list[RuleFinding]:
       findings = []
       # Evaluate conditions against report.model, report.dax, or report.report
       return findings
   ```

2. **Register Recommendation Text**:
   Add an entry in `pbiscan/engine/recommendations.py`:
   ```python
   "CATEGORY_RULE_NAME": {
       "title": "Short descriptive title",
       "issue": "Specific condition detected in the model or report.",
       "impact": "Why this condition matters in Power BI.",
       "recommendation": "Actionable guidance on how to address it.",
   }
   ```

3. **Register the Rule**:
   Append your function to `MODEL_RULES`, `DAX_RULES`, or `REPORT_RULES`.

4. **Add Tests**:
   - Add unit tests in `tests/unit/` testing true-positive and false-positive edge cases.
   - Add a golden PBIP fixture in `tests/golden/` if applicable.

---

## The Studio bundle (`pbiscan/studio/dist`)

`pbiscan/studio/dist` is the built Studio app. It is committed so `pip install` and the hosted site
work without a Node build, and CI fails when it does not match `studio-ui/`. Its file names carry a
content hash, so two branches that both change the Studio always conflict there.

**Never merge those files by hand.** Regenerate them:

```bash
python tools/rebuild_studio.py     # type-checks, builds studio-ui, stages pbiscan/studio/dist
```

- Run it after any change under `studio-ui/`, and commit the result with the change.
- After merging or rebasing onto `main`, resolve conflicts in `studio-ui/` and the rest of the repo
  first (edit, then `git add`), then run the script. It rebuilds the bundle from the merged source and
  marks every `dist` conflict as resolved. If a merge is in progress, finish it with `git commit`.
- It stops with a list of files if any conflict outside `dist` is left.

---

## Submitting Pull Requests

- Ensure `pytest` passes with 100% success.
- If you changed `studio-ui/`, run `python tools/rebuild_studio.py` and commit the rebuilt `pbiscan/studio/dist`.
- Follow PEP 8 conventions and maintain strict type annotations where applicable.
- Keep PRs focused on a single feature, bugfix, or rule addition.

---

## Releasing

Releases go to PyPI from GitHub Actions (`.github/workflows/publish.yml`) using PyPI Trusted
Publishing, so no API token is stored in the repository.

**One-time setup** (needs the PyPI project owner):

1. On [pypi.org](https://pypi.org/manage/account/publishing/), add a *pending publisher*:
   project `pbiscan`, owner `KULLOLLITARUN`, repository `Power-BI-Report-Quality-Performance-Scanner`,
   workflow `publish.yml`, environment `pypi`. Repeat on [test.pypi.org](https://test.pypi.org/manage/account/publishing/)
   with environment `testpypi`.
2. In the GitHub repository settings, create the environments `pypi` and `testpypi`. Add required
   reviewers to `pypi` if you want a person to approve every release.
3. The old `PYPI_API_TOKEN` secret is no longer used and can be deleted.

**Each release:**

1. Set the same new version in `pyproject.toml` and `pbiscan/__init__.py` (a unit test fails if they differ),
   and move the `[Unreleased]` entries in `CHANGELOG.md` under the new version.
2. Optional dry run: in the Actions tab, run *Publish to PyPI* by hand with target `testpypi`, then try
   `pip install -i https://test.pypi.org/simple/ pbiscan`.
3. Publish a GitHub release whose tag is the version (`v1.12.0` or `1.12.0`). The workflow builds the
   package, checks the tag against `pyproject.toml`, installs the wheel in a clean environment and scans
   a fixture with it, and only then uploads. A tag that does not match stops the release.

PyPI never lets you replace a published version, so a mistake means a new version number.
Build locally from a fresh checkout (`python -m build`); a leftover `build/` folder in the repository root
makes Python import it instead of the build tool.
