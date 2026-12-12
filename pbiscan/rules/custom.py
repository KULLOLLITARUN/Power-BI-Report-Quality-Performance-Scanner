"""Custom rules: checks a project defines itself in its config file.

A custom rule tests one text field of the model or report against a regular
expression, for example "measure names must start with m_". It is declared in the
``custom_rules`` list of the config file and needs no Python code:

    {
      "id": "CUSTOM_MEASURE_PREFIX",
      "scope": "measure",
      "field": "name",
      "op": "not_matches",
      "pattern": "^m_",
      "severity": "MEDIUM",
      "message": "Measure names must start with m_."
    }

Like the built-in rules, this module only detects. A broken definition raises
ConfigError before the scan starts: a typo must never silently drop a check that
a CI gate relies on.
"""
from __future__ import annotations

import re
from dataclasses import dataclass
from types import SimpleNamespace
from typing import Any, Iterator

from pbiscan.canonical.model import CanonicalReport
from pbiscan.engine.issue import VALID_SEVERITIES, RuleFinding
from pbiscan.engine.scoring import ConfigError
from pbiscan.rules.catalog import RULES_BY_ID

_ID_PATTERN = re.compile(r"^[A-Z][A-Z0-9_]{2,63}$")
_MAX_PATTERN_LENGTH = 500
_MAX_TITLE_LENGTH = 80
_OPS = ("matches", "not_matches")
_REQUIRED_KEYS = ("id", "scope", "field", "op", "pattern", "severity", "message")
_OPTIONAL_KEYS = ("title", "recommendation", "ignore_case")

# scope -> (category the finding is scored under, fields a rule may test)
SCOPES: dict[str, tuple[str, tuple[str, ...]]] = {
    "measure": ("dax", ("name", "table", "expression")),
    "calculated_column": ("dax", ("name", "table", "expression", "data_type")),
    "table": ("model", ("name", "partition_source")),
    "column": ("model", ("name", "table", "data_type")),
    "page": ("report", ("name",)),
}

_SCOPE_LABEL = {
    "measure": "Measure",
    "calculated_column": "Calculated column",
    "table": "Table",
    "column": "Column",
    "page": "Page",
}

# Tables Power BI generates itself; naming rules on them would only be noise.
_GENERATED_TABLE_PREFIXES = ("localdatetable_", "datetabletemplate_")


@dataclass(frozen=True)
class CustomRule:
    id: str
    scope: str
    category: str
    field: str
    op: str
    pattern: str
    regex: re.Pattern[str]
    severity: str
    title: str
    message: str
    recommendation: str


def parse_custom_rules(config: dict[str, Any]) -> list[CustomRule]:
    """Validate the ``custom_rules`` list of a config and return its rules.

    Raises ConfigError on the first problem, naming the rule and what is wrong.
    """
    raw_rules = config.get("custom_rules", [])
    if not isinstance(raw_rules, list):
        raise ConfigError("'custom_rules' must be a list of rule objects")

    deductions = config.get("deductions", {})
    rules: list[CustomRule] = []
    seen: set[str] = set()
    for index, raw in enumerate(raw_rules, start=1):
        if not isinstance(raw, dict):
            raise ConfigError(f"custom_rules[{index}] must be an object")
        label = f"custom rule {raw.get('id', f'#{index}')!r}"

        missing = [key for key in _REQUIRED_KEYS if key not in raw]
        if missing:
            raise ConfigError(f"{label} is missing required key(s): {', '.join(missing)}")
        unknown = sorted(set(raw) - set(_REQUIRED_KEYS) - set(_OPTIONAL_KEYS))
        if unknown:
            raise ConfigError(f"{label} has unknown key(s): {', '.join(unknown)}")
        for key in (*_REQUIRED_KEYS, "title", "recommendation"):
            if key in raw and (not isinstance(raw[key], str) or not raw[key].strip()):
                raise ConfigError(f"{label}: '{key}' must be a non-empty string")
        if "ignore_case" in raw and not isinstance(raw["ignore_case"], bool):
            raise ConfigError(f"{label}: 'ignore_case' must be true or false")

        rule_id = raw["id"]
        if not _ID_PATTERN.match(rule_id):
            raise ConfigError(
                f"{label}: 'id' must be 3-64 characters of A-Z, 0-9 and _, starting with a letter"
            )
        if rule_id in RULES_BY_ID:
            raise ConfigError(f"{label}: 'id' is already used by a built-in rule")
        if rule_id in seen:
            raise ConfigError(f"{label}: 'id' is used by more than one custom rule")
        seen.add(rule_id)

        scope = raw["scope"]
        if scope not in SCOPES:
            raise ConfigError(f"{label}: 'scope' must be one of {', '.join(SCOPES)}")
        category, fields = SCOPES[scope]
        if raw["field"] not in fields:
            raise ConfigError(
                f"{label}: 'field' for scope '{scope}' must be one of {', '.join(fields)}"
            )
        if raw["op"] not in _OPS:
            raise ConfigError(f"{label}: 'op' must be one of {', '.join(_OPS)}")
        if raw["severity"] not in VALID_SEVERITIES:
            raise ConfigError(
                f"{label}: 'severity' must be one of {', '.join(sorted(VALID_SEVERITIES))}"
            )
        if deductions and raw["severity"] not in deductions:
            raise ConfigError(
                f"{label}: severity '{raw['severity']}' has no entry in the 'deductions' section"
            )

        pattern = raw["pattern"]
        if len(pattern) > _MAX_PATTERN_LENGTH:
            raise ConfigError(f"{label}: 'pattern' is longer than {_MAX_PATTERN_LENGTH} characters")
        try:
            regex = re.compile(pattern, re.IGNORECASE if raw.get("ignore_case") else 0)
        except re.error as exc:
            raise ConfigError(f"{label}: 'pattern' is not a valid regular expression: {exc}") from exc

        title: str = raw["title"] if "title" in raw else rule_id
        if len(title) > _MAX_TITLE_LENGTH:
            raise ConfigError(f"{label}: 'title' is longer than {_MAX_TITLE_LENGTH} characters")

        rules.append(CustomRule(
            id=rule_id,
            scope=scope,
            category=category,
            field=raw["field"],
            op=raw["op"],
            pattern=pattern,
            regex=regex,
            severity=raw["severity"],
            title=title,
            message=raw["message"],
            recommendation=raw.get(
                "recommendation",
                "Review the flagged item against this custom rule in the project's config file.",
            ),
        ))
    return rules


def custom_recommendations(rules: list[CustomRule]) -> dict[str, dict[str, str]]:
    """Recommendation entries for custom rules, shaped like engine/recommendations.py."""
    return {
        rule.id: {
            "title": rule.title,
            "issue": rule.message,
            "impact": f"Flagged by the project's own rule {rule.id}.",
            "recommendation": rule.recommendation,
        }
        for rule in rules
    }


def _is_generated_table(name: str) -> bool:
    return name.lower().startswith(_GENERATED_TABLE_PREFIXES)


def _subjects(report: CanonicalReport, scope: str) -> Iterator[tuple[str, Any]]:
    """Each object in scope as (location, object); fields are read with getattr."""
    if scope == "measure":
        for measure in report.dax.measures:
            yield f"Measure: {measure.name}", measure
    elif scope == "calculated_column":
        for cc in report.dax.calculated_columns:
            if not _is_generated_table(cc.table):
                yield f"Column: {cc.table}[{cc.name}]", cc
    elif scope == "table":
        for table in report.model.tables:
            if not _is_generated_table(table.name):
                yield f"Table: {table.name}", table
    elif scope == "column":
        for table in report.model.tables:
            if _is_generated_table(table.name):
                continue
            for col in table.columns:
                yield f"Column: {table.name}[{col.name}]", col
    elif scope == "page":
        for page in report.report.pages:
            # A page is named for readers by its display name, so that is what "name" tests.
            yield f"Page: {page.label}", SimpleNamespace(name=page.label)


def _excerpt(value: str, limit: int = 60) -> str:
    flat = " ".join(value.split())
    return flat if len(flat) <= limit else flat[: limit - 1] + "…"


def run_custom_rules(report: CanonicalReport, rules: list[CustomRule]) -> list[RuleFinding]:
    """Evaluate every custom rule against the model and report."""
    findings: list[RuleFinding] = []
    for rule in rules:
        for location, subject in _subjects(report, rule.scope):
            value = str(getattr(subject, rule.field, "") or "")
            found = rule.regex.search(value) is not None
            if found != (rule.op == "matches"):
                continue
            verb = "matches" if rule.op == "matches" else "does not match"
            findings.append(RuleFinding(
                rule_id=rule.id,
                category=rule.category,
                severity=rule.severity,
                confidence=100,
                evidence=(
                    f"{_SCOPE_LABEL[rule.scope]} {location.split(': ', 1)[1]}: "
                    f"{rule.field} '{_excerpt(value)}' {verb} /{rule.pattern}/"
                ),
                location=location,
                metadata={"custom_rule": True},
            ))
    return findings
