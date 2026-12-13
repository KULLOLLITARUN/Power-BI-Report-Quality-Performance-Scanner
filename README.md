# pbiscan

**Static analysis for Power BI projects (`.pbip`).** pbiscan reads your semantic model, DAX and report files, and reports the problems that usually cause slow reports, broken refreshes and dead weight, before they reach production. It can also fix some of them safely.

[![CI](https://img.shields.io/github/actions/workflow/status/KULLOLLITARUN/Power-BI-Report-Quality-Performance-Scanner/ci.yml?branch=main&label=CI)](https://github.com/KULLOLLITARUN/Power-BI-Report-Quality-Performance-Scanner/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Python 3.10+](https://img.shields.io/badge/Python-3.10%2B-blue)](pyproject.toml)

**Try it without installing anything:**
[in-browser Studio](https://pbip-sentinel.netlify.app/) (drop a `.pbip` folder on it; scanning happens in your browser and nothing is uploaded) ·
[hosted Studio](https://power-bi-report-quality-performance.onrender.com/) (the free host can take a minute to wake up)

## What it does

- **Scans** a `.pbip` project against 25 rules for the model, DAX and report layout, and gives a health score from 0 to 100.
- **Gates CI.** Fail a build when the score drops or a severity appears. Output as HTML, JSON, SARIF (GitHub Code Scanning) or JUnit XML.
- **Fixes** four kinds of finding with a reviewable plan, a sandbox check and a backup (`pbiscan fix`).
- **Compares** two scans and reports what is new, resolved or worse (`pbiscan diff`).
- **Opens a local Studio** with a findings view, a measure dependency graph, a model map and before/after diffs (`pbiscan studio`).
- **Connects to AI agents** such as Claude and Cursor through an MCP server (`pbiscan mcp`).

pbiscan works on the files in the project folder. It never connects to Power BI or to a dataset, and it runs on Windows, macOS and Linux.

## Install

pbiscan is not on PyPI yet, so install it from source (Python 3.10 or newer):

```bash
git clone https://github.com/KULLOLLITARUN/Power-BI-Report-Quality-Performance-Scanner.git
cd Power-BI-Report-Quality-Performance-Scanner
pip install -e ".[studio,mcp]"
```

The base install is enough for `scan`, `fix` and `diff`. The `studio` extra adds the local web app, and the `mcp` extra adds the agent server.

## Quick start

```bash
pbiscan scan path/to/Report.pbip                      # score and findings in the terminal
pbiscan scan path/to/Report.pbip --format html --out report.html
pbiscan studio path/to/Report.pbip                    # local web app
```

You can pass either the `.pbip` file or the project folder. If a folder holds several reports or models, pbiscan scans the one the `.pbip` file links to (its report, and the model that report points at). With no usable link it takes the first folder in name order, so pass the `.pbip` file itself when in doubt.

## Rules

| Rule | Severity | Confidence | What it flags |
|:---|:---:|:---:|:---|
| `MODEL_BIDIRECTIONAL` | Warning | 100% | Relationships that filter in both directions, which can make filter paths ambiguous. |
| `MODEL_MANY_TO_MANY` | Warning | 100% | Many-to-many relationships. |
| `MODEL_NO_DATE_TABLE` | Warning | 70% | No table is marked as a date table, and none is named like a calendar. |
| `MODEL_HIGH_CARDINALITY` | Advisory | 87% | Columns likely to have very many distinct values, which inflate memory. |
| `MODEL_FACT_TO_FACT` | Advisory | 60% | A many-to-many or one-to-one link between two tables that both hold measures. |
| `M_HARDCODED_DATA_SOURCE` | High | 95% | File paths that exist only on one machine, such as `C:\Users\...`, `D:\Data\...` or `/Volumes/...`, in Power Query. They break scheduled refresh. |
| `MODEL_AUTO_DATETIME_BLOAT` | Medium | 100% | Hidden `LocalDateTable_*` tables created by Auto Date/Time. |
| `M_LOCAL_OR_NETWORK_SOURCE` | Advisory | 70% | A network share (`\\server\share`) or a database server on this machine (`localhost`, `(local)`, `.`) in Power Query. Refresh in the service needs a gateway that can reach it. |
| `MODEL_ONE_TO_ONE_RELATIONSHIP` | Advisory | 65% | One-to-one relationships. The two tables usually describe the same thing and can be merged. |
| `MODEL_UNUSED_INACTIVE_RELATIONSHIP` | Advisory | 75% | An inactive relationship that no `USERELATIONSHIP()` call in the project names. Skipped when a file could not be read. |
| `DAX_SUSPICIOUS_PATTERN` | Advisory | 65% | Patterns worth a second look, such as `FILTER(ALL(...))` and nested `CALCULATE`. |
| `DAX_EXCESSIVE_CALC_COLUMNS` | Medium | 100% | Tables with many calculated columns. |
| `DAX_DUPLICATE_MEASURE` | Medium | 90% | Measures with the same formula. |
| `DAX_UNUSED_MEASURE` | Advisory | 95% | Measures that no visual, filter, bookmark, calculation group, field parameter, role or other measure uses. |
| `DAX_IFERROR_USAGE` | Advisory | 90% | Measures that call `IFERROR()` or `ISERROR()`, which can slow a measure and hide errors. |
| `DAX_MISSING_FORMAT_STRING` | Advisory | 60% | Tables with visible measures that have no format string (one finding per table). Hidden, dynamically formatted and text-returning measures are skipped. |
| `DAX_DIVISION_OPERATOR` | Advisory | 70% | Measures that divide with `/` by something other than a fixed number. A zero divisor gives infinity or NaN where `DIVIDE()` gives a blank. |
| `DAX_DEEP_NESTED_IF` | Advisory | 75% | Measures that nest `IF()` four or more levels deep. `SWITCH()` states the same branches flat. |
| `DAX_SUMMARIZE_EXPRESSION_COLUMNS` | Advisory | 80% | `SUMMARIZE()` used to add `"name", expression` columns, which can be slow or wrong; `ADDCOLUMNS(SUMMARIZE(...))` is safe. Subtotal calls are skipped. |
| `DAX_HASONEVALUE_VALUES` | Advisory | 75% | `HASONEVALUE(col)` with `VALUES(col)` in one measure, which `SELECTEDVALUE(col)` does in one call. |
| `REPORT_VISUAL_BLOAT` | Medium | 100% | Pages with too many visuals. |
| `REPORT_SLICER_BLOAT` | Medium | 100% | Pages with too many slicers. |
| `REPORT_MISSING_MEASURE` | Medium | 90% | A visual or page filter that uses a measure nothing defines. |
| `REPORT_MISSING_COLUMN` | Medium | 85% | A visual or page filter that uses a column its table no longer has. |
| `REPORT_EMPTY_PAGE` | Advisory | 85% | A visible page with no visuals. Hidden pages are skipped. |

Rules below 100% confidence are heuristics. They can flag a design that is intentional. Suppress those (see [Suppressions](#suppressions)) rather than ignoring the report.

## Use it in CI

```bash
# Fail the build if the score is under 85 or any High finding exists
pbiscan scan path/to/Report.pbip --format sarif --out results.sarif --fail-under 85 --fail-on HIGH
```

GitHub Actions, with results shown in Code Scanning:

```yaml
name: Power BI quality gate
on: [push, pull_request]

jobs:
  pbiscan:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      security-events: write
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-python@v5
        with:
          python-version: "3.11"
      - run: pip install "git+https://github.com/KULLOLLITARUN/Power-BI-Report-Quality-Performance-Scanner.git"
      - run: pbiscan scan path/to/Report.pbip --format sarif --out results.sarif --fail-under 80
      - uses: github/codeql-action/upload-sarif@v3
        if: always()
        with:
          sarif_file: results.sarif
```

For Azure DevOps or Jenkins, use `--format junit --out test-results.xml` and publish the file as test results.

## Fix findings: `pbiscan fix`

```bash
pbiscan fix path/to/Report.pbip                       # plan only, nothing is written
pbiscan fix path/to/Report.pbip --interactive --apply # review each patch, then apply
pbiscan fix path/to/Report.pbip --fail-on-remediation-available --quiet   # CI: fail if a safe fix is waiting
```

It can fix `MODEL_BIDIRECTIONAL`, `DAX_UNUSED_MEASURE`, `M_HARDCODED_DATA_SOURCE` and `MODEL_AUTO_DATETIME_BLOAT`.

Every plan is applied to a copy first and rescanned. A patch is rejected if any file would no longer parse. Applying makes a timestamped backup, writes all files or none, and restores the backup if the final rescan fails. A plan exits with code 3 when there are patches to review.

Before it deletes an unused measure, pbiscan checks the model files again for any other mention of it, including perspectives and translations. If a file cannot be read, it refuses to delete.

## Compare two scans: `pbiscan diff`

```bash
pbiscan scan path/to/Report.pbip --format json --out baseline.json
# ... change the report ...
pbiscan diff baseline.json path/to/Report.pbip --fail-on-regression --fail-on-new HIGH
```

## Configuration

pbiscan works with no configuration. To change the score weights, the points each severity costs, the limits (visuals per page, slicers per page, calculated columns per table) or the DAX patterns flagged as suspicious, start from a complete config file:

```bash
pbiscan config --out pbiscan.config.json       # writes the built-in configuration
# edit the file, then:
pbiscan scan path/to/Report.pbip --config pbiscan.config.json
```

Without `--out` the config is printed, so `pbiscan config > pbiscan.config.json` works too. A config file replaces the built-in one entirely, which is why `pbiscan config` prints all of it. A scan with the unedited file behaves exactly like a scan with no file.

Without `--config`, pbiscan looks for `.pbiscan.config.json` in the project folder, then for `rules.config.json` in the folder you run it from. A config file that exists but is invalid stops the scan with an error instead of being skipped, so a broken file cannot quietly change a CI gate.

## Studio

`pbiscan studio path/to/Report.pbip` opens a local app at `http://127.0.0.1:8000` with an overview of findings grouped by rule, the fixes with before/after diffs, a measure dependency graph, a model map, a page-by-page report view and a scan comparison. You can export HTML, SARIF, JUnit or JSON from it.

Studio answers only on your own machine, rejects requests from other websites, and uses a random access token that is part of the URL it prints.

## Use it from an AI agent (MCP)

```bash
claude mcp add pbiscan -- python -m pbiscan mcp
```

For Claude Desktop or Cursor, add this to the client's MCP config file (`claude_desktop_config.json`, or `.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "pbiscan": { "command": "python", "args": ["-m", "pbiscan", "mcp"] }
  }
}
```

If `python` is not the Python where you installed pbiscan, use the full path to that Python. Studio's **Agent & MCP** screen has a step-by-step guide that fills this in for you.

The server has 8 tools. Six only read: `scan_model`, `diff_models`, `get_measure_lineage`, `plan_remediation`, `list_suppressions` and `suggest_dax_rewrite`. Two change files: `apply_remediation` and `add_suppression`. Try them on a copy of a project first.

## Suppressions

To accept a finding on purpose, add it to `pbiscan.suppressions.json` next to the project. The finding stays in the audit trail and is marked suppressed.

```json
{
  "suppressions": [
    {
      "rule_id": "DAX_UNUSED_MEASURE",
      "location": "Measure: StagedKPI",
      "reason": "Staged for the Q4 release"
    }
  ]
}
```

## Custom rules

Add your own naming and pattern checks to the config file, with no code. Each rule tests one text field against a regular expression and is scored, suppressed and exported like a built-in rule.

```json
"custom_rules": [
  {
    "id": "CUSTOM_MEASURE_PREFIX",
    "scope": "measure",
    "field": "name",
    "op": "not_matches",
    "pattern": "^m_",
    "severity": "MEDIUM",
    "title": "Measure name prefix",
    "message": "Measure names must start with m_.",
    "recommendation": "Rename the measure to start with m_."
  }
]
```

| Key | Meaning |
|:---|:---|
| `id` | Required. 3 to 64 characters of `A-Z`, `0-9` and `_`, starting with a letter. Cannot reuse a built-in rule id. |
| `scope` | Required. `measure`, `calculated_column`, `table`, `column` (columns from the data source) or `page`. |
| `field` | Required. `measure`: `name`, `table`, `expression`. `calculated_column`: `name`, `table`, `expression`, `data_type`. `table`: `name`, `partition_source`. `column`: `name`, `table`, `data_type`. `page`: `name`. |
| `op` | Required. `matches` flags a value the pattern finds; `not_matches` flags a value it does not find. |
| `pattern` | Required. A Python regular expression, searched anywhere in the value (use `^` and `$` to anchor). At most 500 characters. |
| `severity` | Required. `CRITICAL`, `HIGH`, `MEDIUM`, `WARNING`, `ADVISORY` or `LOW`. Must have an entry in `deductions`. |
| `message` | Required. What the finding says. |
| `title`, `recommendation`, `ignore_case` | Optional. |

Pass the file with `--config`, or save it as `.pbiscan.config.json` in the project folder. A config file replaces the default one, so start from the full built-in config (see [Configuration](#configuration): `pbiscan config --out pbiscan.config.json`) and add `custom_rules` to it. A mistake in a rule (a typo in a key, a bad pattern) stops the scan with a message instead of skipping the rule. Auto-generated `LocalDateTable_*` tables are skipped. The in-browser Studio does not read config files, so it does not run custom rules; the command line, CI, the local Studio and the MCP server do.

## Limits worth knowing

- **Static analysis only.** pbiscan cannot measure real query speed or memory. Its performance rules point at patterns worth reviewing.
- **"Unused" means unused in this project.** Other reports, Excel workbooks and tools that use the same semantic model are invisible to it. Check before you delete a measure from a shared model.
- **A file that cannot be read turns off unused-measure detection** for that scan, because the unread file might be the only place a measure is used. The scan warnings name the file.
- **Heuristic rules are labelled** by their confidence below 100%. Expect some false positives and use suppressions.
- It has been run against about 940 public PBIP projects from GitHub (most in the newer per-page PBIR format, some in the older single `report.json` format). That turned up several false positives, which are fixed and covered by tests. `REPORT_MISSING_COLUMN` was also checked by breaking a column on purpose in copies of real projects (68 tries): it found every one. These are public portfolio and demo projects, so large company reports may behave differently, and other false positives may remain. If you find one, please [open an issue](https://github.com/KULLOLLITARUN/Power-BI-Report-Quality-Performance-Scanner/issues).

## Privacy

Scanning, `fix`, `diff`, Studio and the MCP server run on your machine and make no network calls. The one exception is the optional DAX rewrite advisor (the `suggest_dax_rewrite` tool, and the Measures screen in Studio). Only if you set your own `GROQ_API_KEY` is the DAX you ask it to rewrite sent to Groq. Without the key, nothing is sent.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/architecture-dark.svg">
  <img src="docs/architecture-light.svg" alt="pbiscan architecture. The CLI, Studio and AI agents all call ScanService, which extracts the .pbip project, builds a canonical model, runs the rules and produces issues and a score. Those feed the reports and the CI gate, and the fix engine, which backs up and patches the project. The in-browser Studio is a parity-tested copy of the rules." width="100%">
</picture>

Every way of running pbiscan (the CLI, Studio and AI agents over MCP) calls the same `ScanService`. It reads the model and the report, builds a canonical model with a DAX dependency graph, runs the detect-only rules, and turns the findings into advice and a score. The fix engine plans patches from those findings, checks them on a copy, backs up the project and then writes them.

The in-browser Studio runs a TypeScript port of the same engine. A parity test compares both engines on every test fixture, so the browser and the command line agree.

<sub>Diagram drawn with [Archify](https://github.com/tt-a1i/archify) (Apache-2.0).</sub>

## Development

```bash
pip install -e ".[dev]"
python -m pytest                          # everything, about 3 minutes (what CI runs)
python -m pytest -m "not slow and not parity"   # quick loop, about 25 seconds
ruff check pbiscan tests
mypy pbiscan
```

The Studio source is in `studio-ui/`. The built app in `pbiscan/studio/dist` is committed because it ships in the package, so rebuild it after any change there:

```bash
cd studio-ui
npm ci
node node_modules/typescript/bin/tsc --noEmit -p .
node node_modules/vite/bin/vite.js build
```

Call the tools through `node` as shown, because `npx` and `npm run` break when the repository path contains `&`. New detection needs a golden fixture under `tests/golden/` and a test with a true-positive control. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT. See [LICENSE](LICENSE).
