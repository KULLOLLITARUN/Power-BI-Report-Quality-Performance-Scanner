"""Model quality rules — M001 through M005.

Each function:
  - accepts a CanonicalReport
  - returns list[RuleFinding]
  - contains ONLY detection logic
  - does NOT import from pbiscan.extraction  (Contract 2)
  - does NOT contain recommendation prose    (Contract 3)
  - does NOT call external services          (Contract 6)
"""
from __future__ import annotations

import re
from pbiscan.canonical.model import (
    CanonicalReport, Column, Table, looks_like_date_table_name, looks_like_dimension_name,
)
from pbiscan.engine.issue import RuleFinding
from pbiscan.rules.catalog import new_finding


# ---------------------------------------------------------------------------
# M001 — Bi-directional relationship
# ---------------------------------------------------------------------------

def check_bidirectional(report: CanonicalReport) -> list[RuleFinding]:
    """M001 — Detect relationships with bidirectional cross-filter direction."""
    findings: list[RuleFinding] = []
    for rel in report.model.relationships:
        if rel.cross_filter_direction.lower() in ("both", "bothdirections", "2"):
            findings.append(new_finding(
                "MODEL_BIDIRECTIONAL",
                evidence=(
                    f"{rel.from_table}[{rel.from_column}] ↔ "
                    f"{rel.to_table}[{rel.to_column}], "
                    f"crossFilterDirection={rel.cross_filter_direction}"
                ),
                location=(
                    f"{rel.from_table}[{rel.from_column}] ↔ "
                    f"{rel.to_table}[{rel.to_column}]"
                ),
            ))
    return findings


# ---------------------------------------------------------------------------
# M002 — Many-to-many relationship
# ---------------------------------------------------------------------------

def check_many_to_many(report: CanonicalReport) -> list[RuleFinding]:
    """M002 — Detect many-to-many cardinality relationships."""
    findings: list[RuleFinding] = []
    for rel in report.model.relationships:
        if rel.cardinality.lower() in ("manytomany", "many_to_many", "m:m", "many:many"):
            findings.append(new_finding(
                "MODEL_MANY_TO_MANY",
                evidence=(
                    f"{rel.from_table}[{rel.from_column}] → "
                    f"{rel.to_table}[{rel.to_column}], "
                    f"cardinality={rel.cardinality}"
                ),
                location=(
                    f"{rel.from_table}[{rel.from_column}] → "
                    f"{rel.to_table}[{rel.to_column}]"
                ),
            ))
    return findings


# ---------------------------------------------------------------------------
# M003 — No date table
# ---------------------------------------------------------------------------

def check_no_date_table(report: CanonicalReport) -> list[RuleFinding]:
    """M003 — Detect absence of a dedicated date dimension.

    Confidence: 70% (structural heuristic).
    Uses hedged language — does NOT claim the model definitely lacks a date table.
    """
    if not report.model.tables:
        return []

    has_date_table = any(
        t.is_date_table or _is_date_candidate(t)
        for t in report.model.tables
    )

    if not has_date_table:
        table_names = [t.name for t in report.model.tables]
        return [new_finding(
            "MODEL_NO_DATE_TABLE",
            evidence=(
                f"No table is marked as a Date Table and no table matches "
                f"date-dimension naming or data-category signals. "
                f"Tables found: {table_names}"
            ),
            location=None,
        )]
    return []


def _is_date_candidate(table: Table) -> bool:
    """Heuristic: does the table look like a date dimension?"""
    if looks_like_date_table_name(table.name):
        return True
    # Check column data categories
    for col in table.columns:
        if col.data_category and col.data_category.lower() in ("time", "date"):
            return True
    return False


# ---------------------------------------------------------------------------
# M004 — High-cardinality column
# ---------------------------------------------------------------------------

def check_high_cardinality(report: CanonicalReport) -> list[RuleFinding]:
    """M004 — Detect potential high-cardinality columns.

    Confidence: 87% (structural signal).
    Cannot prove actual VertiPaq memory impact without runtime analysis.
    """
    findings: list[RuleFinding] = []
    for table in report.model.tables:
        for col in table.columns:
            if _is_high_cardinality_candidate(col):
                findings.append(new_finding(
                    "MODEL_HIGH_CARDINALITY",
                    evidence=(
                        f"{table.name}[{col.name}]: "
                        f"dataType={col.data_type}, "
                        f"isUnique={col.is_unique}, "
                        f"inRelationship={col.in_relationship}"
                    ),
                    location=f"{table.name}[{col.name}]",
                ))
    return findings


def _is_high_cardinality_candidate(col: Column) -> bool:
    """Structural heuristic: string column that is unique and not in a relationship."""
    if col.data_type.lower() not in ("string", "text"):
        return False
    if col.in_relationship:
        # Relationship keys are expected to repeat; not a cardinality concern
        return False
    return bool(col.is_unique)


# ---------------------------------------------------------------------------
# M005 — Fact-to-fact relationship
# ---------------------------------------------------------------------------

def check_fact_to_fact(report: CanonicalReport) -> list[RuleFinding]:
    """M005 — Detect potential fact-to-fact relationships.

    Only many-to-many and one-to-one relationships between two tables that both hold measures and
    neither of which is named like a dimension. Standard many-to-one relationships are skipped.

    Confidence: 60% (naming + measure-presence heuristic).
    Does NOT claim certainty.
    """
    findings: list[RuleFinding] = []
    measure_tables = {m.table for m in report.dax.measures}

    for rel in report.model.relationships:
        from_has_measures = rel.from_table in measure_tables
        to_has_measures = rel.to_table in measure_tables

        if not (from_has_measures and to_has_measures):
            continue
        # A standard many-to-one has a unique "one" side, which is a dimension whatever it is called
        # and however many measures it holds (a Customer table with "# Customers" is still a dimension).
        # Only a link that is many-to-many or one-to-one can join two fact tables directly.
        if rel.cardinality not in ("manyToMany", "oneToOne"):
            continue

        from_looks_like_dim = looks_like_dimension_name(rel.from_table)
        to_looks_like_dim = looks_like_dimension_name(rel.to_table)

        if not from_looks_like_dim and not to_looks_like_dim:
            findings.append(new_finding(
                "MODEL_FACT_TO_FACT",
                evidence=(
                    f"{rel.from_table} → {rel.to_table}: "
                    f"both tables contain measures and neither matches "
                    f"a dimension naming pattern."
                ),
                location=f"{rel.from_table} → {rel.to_table}",
            ))
    return findings


# ---------------------------------------------------------------------------
# M006 — Hardcoded local data source in Power Query (M) partition
# ---------------------------------------------------------------------------

# A quoted path that only exists on one machine: a drive letter on any drive (C:\..., D:/...,
# a mapped Z:\...), or a /Users, /home or /Volumes path. A bare drive ("C:\") or a URL is not
# enough. The fixer (remediation/patchers/datasource.py) keeps its own, narrower pattern: it
# only rewrites paths under a user-profile folder, so a flagged path it does not recognise
# gets no automatic fix. Mirrored by LOCAL_PATH_PATTERN in studio-ui/src/engine/clientScanner.ts.
_LOCAL_USER_PATH_PATTERN = re.compile(
    r'["\'](?:[a-zA-Z]:[\\/][^"\']+|(?:/users/|/home/|/volumes/)[^"\']*)["\']',
    re.IGNORECASE,
)

def check_hardcoded_data_sources(report: CanonicalReport) -> list[RuleFinding]:
    """M006 — Detect hardcoded local developer workstation file paths in M partition sources."""
    findings: list[RuleFinding] = []

    for table in report.model.tables:
        source_expr = table.partition_source or ""
        if not source_expr:
            continue

        matches = _LOCAL_USER_PATH_PATTERN.findall(source_expr)
        if matches:
            cleaned_paths = [m.strip('\'"') for m in matches]
            findings.append(new_finding(
                "M_HARDCODED_DATA_SOURCE",
                evidence=(
                    f"Table '{table.name}' contains hardcoded local workstation file path(s): "
                    f"{', '.join(cleaned_paths)}"
                ),
                location=f"Table: {table.name}",
            ))

    return findings


# ---------------------------------------------------------------------------
# M008 — Network share or local server in Power Query (M) partition
# ---------------------------------------------------------------------------

# A UNC path in an M text literal: "\\server\share\file.csv". M text has no backslash escapes.
_UNC_PATH_PATTERN = re.compile(r'"\\\\[^\\/"\s]+[\\/][^"]*"')
# The first argument of a database connector naming this machine: localhost, 127.0.0.1,
# (local), "." or (localdb), optionally with an instance (\SQLEXPRESS) or a port (,1433 / :5432).
_LOCAL_SERVER_PATTERN = re.compile(
    r'\b(?:Sql\.Databases?|PostgreSQL\.Database|MySQL\.Database|Oracle\.Database|'
    r'AnalysisServices\.Databases?)\s*\(\s*'
    r'"(?:localhost|127\.0\.0\.1|\(local\)|\.|\(localdb\))(?:[\\,:][^"]*)?"',
    re.IGNORECASE,
)
_MAX_NAMED_SOURCES = 3


def check_local_or_network_sources(report: CanonicalReport) -> list[RuleFinding]:
    """M008 — Detect network share paths and local database servers in M partition sources.

    Both work on the author's machine, but a refresh in the Power BI service needs an
    on-premises data gateway that can reach the share or that is the server itself.
    That is a valid setup, so this is advisory.

    Confidence: 70%.
    """
    findings: list[RuleFinding] = []
    for table in report.model.tables:
        source_expr = table.partition_source or ""
        if not source_expr:
            continue
        found = [m.group(0) for m in _UNC_PATH_PATTERN.finditer(source_expr)]
        found += [m.group(0).split("(", 1)[1].strip() for m in _LOCAL_SERVER_PATTERN.finditer(source_expr)]
        if not found:
            continue
        shown = ", ".join(found[:_MAX_NAMED_SOURCES])
        more = f" and {len(found) - _MAX_NAMED_SOURCES} more" if len(found) > _MAX_NAMED_SOURCES else ""
        findings.append(new_finding(
            "M_LOCAL_OR_NETWORK_SOURCE",
            evidence=f"Table '{table.name}' reads from a network share or local server: {shown}{more}",
            location=f"Table: {table.name}",
        ))
    return findings


# ---------------------------------------------------------------------------
# M007 — Auto Date/Time bloat
# ---------------------------------------------------------------------------

def check_auto_datetime_bloat(report: CanonicalReport) -> list[RuleFinding]:
    """M007 — Detect auto-generated LocalDateTable_* tables created by Power BI's Auto Date/Time feature."""
    findings: list[RuleFinding] = []
    local_date_tables = [t.name for t in report.model.tables if t.name.startswith("LocalDateTable_")]

    if local_date_tables:
        count = len(local_date_tables)
        sample = local_date_tables[:5]
        more_str = f" and {count - 5} more" if count > 5 else ""
        findings.append(new_finding(
            "MODEL_AUTO_DATETIME_BLOAT",
            evidence=(
                f"Model contains {count} auto-generated local date table(s) due to enabled Auto Date/Time: "
                f"{', '.join(sample)}{more_str}."
            ),
            location="Model",
        ))

    return findings


# ---------------------------------------------------------------------------
# M009 — One-to-one relationship
# ---------------------------------------------------------------------------

def check_one_to_one(report: CanonicalReport) -> list[RuleFinding]:
    """M009 — Detect one-to-one relationships.

    Two tables joined one-to-one usually describe the same entity and can be merged into one
    table, which drops a relationship and a join from every query that spans them.

    Confidence: 65%. Some one-to-one links are deliberate, for example a security or
    sensitive-column table kept apart, or a wide table split by refresh rate.
    """
    findings: list[RuleFinding] = []
    for rel in report.model.relationships:
        if rel.cardinality.lower() in ("onetoone", "one_to_one", "1:1", "one:one"):
            findings.append(new_finding(
                "MODEL_ONE_TO_ONE_RELATIONSHIP",
                evidence=(
                    f"{rel.from_table}[{rel.from_column}] \u2192 "
                    f"{rel.to_table}[{rel.to_column}], "
                    "cardinality=oneToOne"
                ),
                location=(
                    f"{rel.from_table}[{rel.from_column}] \u2192 "
                    f"{rel.to_table}[{rel.to_column}]"
                ),
            ))
    return findings


# ---------------------------------------------------------------------------
# M010 — Inactive relationship that no DAX activates
# ---------------------------------------------------------------------------

# Power BI creates and manages these tables and their relationships itself (Auto Date/Time), so an
# inactive one there is not something to delete. Mirrored by isAutoDateTable in studio-ui/src/lib/model.ts.
_AUTO_DATE_TABLE = re.compile(r"^(?:LocalDateTable_|DateTableTemplate_)", re.IGNORECASE)
_USERELATIONSHIP_CALL = re.compile(r"\bUSERELATIONSHIP\s*\(", re.IGNORECASE)
_COLUMN_REF = r"(?:'(?:[^']|'')+'|[A-Za-z_][\w ]*?)\[(?:[^\]]|\]\])+\]"
_USERELATIONSHIP_ARGS = re.compile(
    r"\bUSERELATIONSHIP\s*\(\s*(" + _COLUMN_REF + r")\s*,\s*(" + _COLUMN_REF + r")\s*\)", re.IGNORECASE
)
_REF_PARTS = re.compile(r"^\s*(?:'((?:[^']|'')+)'|([^\[]+?))\s*\[((?:[^\]]|\]\])+)\]\s*$")


def _column_ref_key(ref: str) -> tuple[str, str] | None:
    """(table, column), lower-cased, from `Table[Col]` or `'Table Name'[Col]`; None for anything else."""
    parts = _REF_PARTS.match(ref)
    if not parts:
        return None
    table = (parts.group(1) or parts.group(2)).replace("''", "'").strip().lower()
    return table, parts.group(3).replace("]]", "]").strip().lower()


def activated_relationships(texts: list[str]) -> set[frozenset[tuple[str, str]]] | None:
    """The column pairs that some USERELATIONSHIP() call in `texts` names, or None if a call cannot be read.

    A call whose arguments are not two plain Table[Column] references (a variable, a line break
    inside the JSON text, a computed name) makes the answer None: the caller must not assume
    that anything is unused. Mirrored by activatedRelationships in
    studio-ui/src/engine/clientScanner.ts.
    """
    found: set[frozenset[tuple[str, str]]] = set()
    for text in texts:
        calls = len(_USERELATIONSHIP_CALL.findall(text))
        if not calls:
            continue
        parsed = 0
        for match in _USERELATIONSHIP_ARGS.finditer(text):
            first, second = _column_ref_key(match.group(1)), _column_ref_key(match.group(2))
            if first is None or second is None:
                return None
            found.add(frozenset((first, second)))
            parsed += 1
        if parsed != calls:
            return None
    return found


def check_unused_inactive_relationships(report: CanonicalReport) -> list[RuleFinding]:
    """M010 — Detect inactive relationships that no USERELATIONSHIP() call activates.

    An inactive relationship does nothing until a measure activates it with USERELATIONSHIP(),
    so one that no DAX names is dead weight. Skips the rule when any project file could not be
    read, or when a USERELATIONSHIP() call cannot be read as two plain column references.

    Relationships to the tables Auto Date/Time generates (LocalDateTable_*, DateTableTemplate_*) are
    skipped: Power BI manages them.

    Confidence: 75%. pbiscan sees one project: another report, Excel or a query tool that uses
    the same model can call USERELATIONSHIP() on it.
    """
    findings: list[RuleFinding] = []
    inactive = [
        rel for rel in report.model.relationships
        if not rel.is_active
        and not _AUTO_DATE_TABLE.match(rel.from_table)
        and not _AUTO_DATE_TABLE.match(rel.to_table)
    ]
    if not inactive or report.unread_files:
        return findings
    used = activated_relationships(report.dax_search_text)
    if used is None:
        return findings
    for rel in inactive:
        pair = frozenset((
            (rel.from_table.lower(), rel.from_column.lower()),
            (rel.to_table.lower(), rel.to_column.lower()),
        ))
        if pair in used:
            continue
        findings.append(new_finding(
            "MODEL_UNUSED_INACTIVE_RELATIONSHIP",
            evidence=(
                f"{rel.from_table}[{rel.from_column}] \u2192 {rel.to_table}[{rel.to_column}] "
                "is inactive and no USERELATIONSHIP() call in this project names it"
            ),
            location=f"{rel.from_table}[{rel.from_column}] \u2192 {rel.to_table}[{rel.to_column}]",
        ))
    return findings


# ---------------------------------------------------------------------------
# Rule registry — used by the pipeline
# ---------------------------------------------------------------------------

MODEL_RULES = [
    check_bidirectional,
    check_many_to_many,
    check_no_date_table,
    check_high_cardinality,
    check_fact_to_fact,
    check_hardcoded_data_sources,
    check_auto_datetime_bloat,
    check_local_or_network_sources,
    check_one_to_one,
    check_unused_inactive_relationships,
]
