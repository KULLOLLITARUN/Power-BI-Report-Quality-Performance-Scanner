"""DAX quality rules — D001 through D004.

Each function:
  - accepts a CanonicalReport
  - returns list[RuleFinding]
  - contains ONLY detection logic
  - does NOT import from pbiscan.extraction
  - does NOT contain recommendation prose
"""
from __future__ import annotations

import hashlib
import re

from pbiscan.canonical.model import CanonicalReport
from pbiscan.engine.issue import RuleFinding
from pbiscan.rules.catalog import new_finding


# ---------------------------------------------------------------------------
# Shared helpers
# ---------------------------------------------------------------------------

def _walk_dax(expr: str, *, drop_comments: bool, blank: str) -> str:
    """Single pass over a DAX expression, aware of strings, names and comments.

    ``blank`` controls which literal contents are replaced by spaces (delimiters
    and length are kept): ``""`` none, ``"strings"`` only "text" literals,
    ``"all"`` also 'Table Names' and [Column Names].
    """
    out: list[str] = []
    i, n = 0, len(expr)
    while i < n:
        ch = expr[i]
        if ch in ('"', "'", "["):
            close = {'"': '"', "'": "'", "[": "]"}[ch]
            do_blank = blank == "all" or (blank == "strings" and ch == '"')
            out.append(ch)
            i += 1
            while i < n:
                c = expr[i]
                if c == close:
                    # A doubled delimiter ("", '' or ]]) is an escaped character, not the end.
                    if i + 1 < n and expr[i + 1] == close:
                        out.append("  " if do_blank else c + c)
                        i += 2
                        continue
                    out.append(c)
                    i += 1
                    break
                out.append(" " if do_blank and c != "\n" else c)
                i += 1
        elif drop_comments and (expr.startswith("//", i) or expr.startswith("--", i)):
            while i < n and expr[i] != "\n":
                i += 1
            out.append(" ")
        elif drop_comments and expr.startswith("/*", i):
            end = expr.find("*/", i + 2)
            i = n if end == -1 else end + 2
            out.append(" ")
        else:
            out.append(ch)
            i += 1
    return "".join(out)


def strip_dax_comments(expr: str) -> str:
    """Remove ``//``, ``--`` and ``/* */`` comments without touching string literals.

    Comment markers inside "text" literals (e.g. URLs), 'Table Names' and
    [Column Names] are preserved. A removed comment becomes a single space so
    adjacent tokens never fuse.
    """
    return _walk_dax(expr, drop_comments=True, blank="")


def dax_code_only(expr: str) -> str:
    """Comments removed and "text" literal contents blanked: safe to regex for code."""
    return _walk_dax(expr, drop_comments=True, blank="strings")


_CALCULATE_CALL = re.compile(r"\bCALCULATE\s*\(", re.IGNORECASE)


def has_nested_calculate(expr: str) -> bool:
    """True when a CALCULATE( call appears inside another CALCULATE's arguments.

    Sequential calls such as ``CALCULATE(a) + CALCULATE(b)`` are not nested.
    """
    code = _walk_dax(expr, drop_comments=True, blank="all")
    opens = [m.end() for m in _CALCULATE_CALL.finditer(code)]  # index just past "("
    for idx, start in enumerate(opens):
        depth = 1
        pos = start
        while pos < len(code) and depth:
            if code[pos] == "(":
                depth += 1
            elif code[pos] == ")":
                depth -= 1
            pos += 1
        end = pos if depth == 0 else len(code)
        if any(start <= later < end for later in opens[idx + 1:]):
            return True
    return False


# ---------------------------------------------------------------------------
# D001 — Suspicious DAX patterns
# ---------------------------------------------------------------------------

# Patterns are defined here but should ultimately be driven from rules.config.json.
# The pipeline passes config to rule functions via keyword arguments.
# The nested-CALCULATE regex is the shipped default (and what rules.config.json
# carries). A regex cannot tell nesting from sequential calls, so this exact
# pattern is evaluated with a parenthesis-depth check instead.
_NESTED_CALCULATE_PATTERN = r"CALCULATE\s*\(.*?CALCULATE\s*\("

_DEFAULT_SUSPICIOUS_PATTERNS: list[tuple[str, str]] = [
    (
        r"FILTER\s*\(\s*ALL\s*\(",
        "FILTER(ALL(...)) — consider CALCULATE with filter arguments",
    ),
    (
        r"\bEARLIER\s*\(",
        "EARLIER() — legacy iterator function; consider VAR/RETURN instead",
    ),
    (
        _NESTED_CALCULATE_PATTERN,
        "Nested CALCULATE() — verify context-transition behaviour",
    ),
]


def check_suspicious_dax(
    report: CanonicalReport,
    patterns: list[tuple[str, str]] | None = None,
) -> list[RuleFinding]:
    """D001 — Detect suspicious DAX patterns in measure expressions.

    Confidence: max 65% (heuristic).
    This indicates 'worth reviewing', NOT 'this measure is slow'.
    Only runtime analysis can prove actual performance impact.
    """
    if patterns is None:
        patterns = _DEFAULT_SUSPICIOUS_PATTERNS

    findings: list[RuleFinding] = []
    for measure in report.dax.measures:
        # Match against code only: commented-out DAX must not raise findings.
        code = dax_code_only(measure.expression)
        for pattern, description in patterns:
            if pattern == _NESTED_CALCULATE_PATTERN:
                matched = has_nested_calculate(measure.expression)
            else:
                matched = re.search(pattern, code, re.IGNORECASE | re.DOTALL) is not None
            if matched:
                findings.append(new_finding(
                    "DAX_SUSPICIOUS_PATTERN",
                    evidence=(
                        f"Measure '{measure.name}' [{measure.table}]: "
                        f"{description}"
                    ),
                    location=f"Measure: {measure.name}",
                    metadata={"matched_pattern": pattern},
                ))
                break  # one finding per measure; first match wins
    return findings


# ---------------------------------------------------------------------------
# D002 — Excessive calculated columns
# ---------------------------------------------------------------------------

def check_excessive_calc_columns(
    report: CanonicalReport,
    threshold: int = 4,
) -> list[RuleFinding]:
    """D002 — Detect tables with more than `threshold` calculated columns.

    Confidence: 100% (deterministic count).
    Threshold is passed from rules.config.json by the pipeline.
    """
    findings: list[RuleFinding] = []

    # Group calculated columns by table
    table_calc_cols: dict[str, list[str]] = {}
    for cc in report.dax.calculated_columns:
        table_calc_cols.setdefault(cc.table, []).append(cc.name)

    # Map table names to Table objects for metadata checks
    table_map = {t.name.lower(): t for t in report.model.tables}

    for table_name, col_names in table_calc_cols.items():
        table_obj = table_map.get(table_name.lower())
        # Skip hidden/internal tables (e.g. LocalDateTable, DateTableTemplate)
        if table_obj and table_obj.hidden:
            continue

        if len(col_names) > threshold:
            findings.append(new_finding(
                "DAX_EXCESSIVE_CALC_COLUMNS",
                evidence=(
                    f"Table '{table_name}' has {len(col_names)} calculated "
                    f"columns (threshold: {threshold}). "
                    f"Columns: {col_names}"
                ),
                location=f"Table: {table_name}",
            ))
    return findings


# ---------------------------------------------------------------------------
# D003 — Duplicate measure logic
# ---------------------------------------------------------------------------

# Quoted names and "text" literals, in the order they appear. Only the literals matter here;
# matching the names too keeps a quote inside 'Table "x"' or [Col "x"] from starting a literal.
_QUOTED_TOKEN = re.compile(r"'(?:[^']|'')*'|\[(?:[^\]]|\]\])*\]|\"(?:[^\"]|\"\")*\"")


def _normalise_expression(expr: str) -> str:
    """Normalise a DAX expression for duplicate detection.

    Normalisation steps:
      1. Strip single-line comments (-- ...) and block comments (/* ... */)
      2. Collapse all whitespace to single spaces
      3. Strip spaces around ( ) [ ] to make formatting-only diffs identical
      4. Lowercase (DAX names and keywords are case-insensitive)

    The text inside "text" literals is kept as written: "ABC" and "abc" are different values.
    """
    # Strip comments (string-aware, so "https://x" keeps its //)
    expr = strip_dax_comments(expr)
    # Park each "text" literal behind a placeholder so the steps below cannot change it.
    literals: list[str] = []

    def park(match: re.Match[str]) -> str:
        token = match.group(0)
        if not token.startswith('"'):
            return token
        literals.append(token)
        return f"\x00{len(literals) - 1}\x00"

    expr = _QUOTED_TOKEN.sub(park, expr)
    expr = re.sub(r"\s+", " ", expr).strip()
    expr = re.sub(r"\(\s+", "(", expr)
    expr = re.sub(r"\s+\)", ")", expr)
    expr = re.sub(r"\[\s+", "[", expr)
    expr = re.sub(r"\s+\]", "]", expr)
    expr = expr.lower()
    return re.sub(r"\x00(\d+)\x00", lambda m: literals[int(m.group(1))], expr)


# Normalised expressions this short are constants; the Studio scanner uses the same cutoff.
_MIN_DUPLICATE_LENGTH = 5


def check_duplicate_measures(report: CanonicalReport) -> list[RuleFinding]:
    """D003 — Detect measures with identical normalised expressions.

    Confidence: 90% (normalisation may occasionally over-match).
    Does NOT recommend deleting measures — context may matter.
    """
    findings: list[RuleFinding] = []
    hash_to_measures: dict[str, list[str]] = {}

    for measure in report.dax.measures:
        normalised = _normalise_expression(measure.expression)
        if len(normalised) <= _MIN_DUPLICATE_LENGTH:
            continue  # trivial constants (0, 1, BLANK()) are intentionally identical
        digest = hashlib.md5(normalised.encode("utf-8"), usedforsecurity=False).hexdigest()
        hash_to_measures.setdefault(digest, []).append(
            f"{measure.table}[{measure.name}]"
        )

    reported_hashes: set[str] = set()
    for digest, names in hash_to_measures.items():
        if len(names) > 1 and digest not in reported_hashes:
            reported_hashes.add(digest)
            findings.append(new_finding(
                "DAX_DUPLICATE_MEASURE",
                evidence=(
                    f"Measures with identical normalised expressions: {names}"
                ),
                location=", ".join(names),
            ))
    return findings


# ---------------------------------------------------------------------------
# D004 — Unused measure
# ---------------------------------------------------------------------------

def _build_cross_measure_reference_map(
    report: CanonicalReport,
) -> dict[str, set[str]]:
    """Build a map: measure_name → set of other measures that reference it.

    This is a shallow (one-level) scan using regex pattern matching.
    It detects direct references of the form [MeasureName] within
    another measure's expression.

    This is critical for D004 correctness: a measure is NOT unused if
    it is referenced by another measure, even if not directly bound to
    a visual.
    """
    all_measure_names = {m.name for m in report.dax.measures}
    # Map: measure_name → set of measure_names that reference it
    referenced_by: dict[str, set[str]] = {n: set() for n in all_measure_names}

    for measure in report.dax.measures:
        for other_name in all_measure_names:
            if other_name == measure.name:
                continue
            # Match [OtherMeasureName] in the expression (case-insensitive)
            pattern = r"\[" + re.escape(other_name) + r"\]"
            if re.search(pattern, measure.expression, re.IGNORECASE):
                referenced_by[other_name].add(measure.name)

    return referenced_by


def check_unused_measures(report: CanonicalReport) -> list[RuleFinding]:
    """D004 — Detect measures unused in visuals AND not referenced by other measures.

    A measure is considered unused ONLY when BOTH conditions are true:
      1. NOT directly used by any report visual (not in any measure_refs)
      2. NOT referenced (directly or transitively) by any measure used in visuals

    This prevents false positives for base measures that are building blocks
    for higher-level measures but not directly bound to visuals.

    Returns nothing when any project file could not be read: a skipped file
    may be the only place a measure is used, and `pbiscan fix` deletes what
    this rule reports.

    Confidence: 95% (two-signal detection).
    """
    findings: list[RuleFinding] = []
    if report.unread_files:
        return findings

    # Collect all measure names referenced by report visuals and semantic reference index
    active_root_measures: set[str] = set()
    for page in report.report.pages:
        for visual in page.visuals:
            for ref in visual.measure_refs:
                active_root_measures.add(ref)

    if hasattr(report, "semantic_references") and report.semantic_references:
        active_root_measures = active_root_measures | report.semantic_references.active_root_measure_names()

    dax_graph = getattr(report, "dax_graph", None)

    for measure in report.dax.measures:
        if dax_graph and hasattr(dax_graph, "is_reachable_from_visual") and dax_graph.nodes:
            is_used = dax_graph.is_reachable_from_visual(measure.name, active_root_measures)
        else:
            in_visual = measure.name.lower() in {r.lower() for r in active_root_measures}
            referenced_by = _build_cross_measure_reference_map(report)
            in_measure = bool(referenced_by.get(measure.name))
            is_used = in_visual or in_measure

        if not is_used:
            findings.append(new_finding(
                "DAX_UNUSED_MEASURE",
                evidence=(
                    f"Measure '{measure.name}' [{measure.table}]: "
                    f"not referenced by any report visual and not "
                    f"referenced by any other measure."
                ),
                location=f"Measure: {measure.name}",
            ))
    return findings


# ---------------------------------------------------------------------------
# D005 — IFERROR / ISERROR
# ---------------------------------------------------------------------------

_ERROR_FUNCTION_CALL = re.compile(r"\b(IFERROR|ISERROR)\s*\(", re.IGNORECASE)


def check_iferror_usage(report: CanonicalReport) -> list[RuleFinding]:
    """D005 — Detect IFERROR() and ISERROR() calls in measure expressions.

    Both force the engine to evaluate its argument and then test it for an error,
    which can slow a measure down, and they also hide errors that point at bad
    data or logic. A targeted test such as DIVIDE() or ISBLANK() is usually better.

    Confidence: 90% (the call is certain; whether it is avoidable is a judgement).
    Calls in comments, text literals and names are ignored.
    """
    findings: list[RuleFinding] = []
    for measure in report.dax.measures:
        code = _walk_dax(measure.expression, drop_comments=True, blank="all")
        functions = sorted({m.group(1).upper() for m in _ERROR_FUNCTION_CALL.finditer(code)})
        if functions:
            findings.append(new_finding(
                "DAX_IFERROR_USAGE",
                evidence=(
                    f"Measure '{measure.name}' [{measure.table}]: "
                    f"uses {', '.join(functions)}()"
                ),
                location=f"Measure: {measure.name}",
            ))
    return findings


# ---------------------------------------------------------------------------
# D006 — Measures without a format string
# ---------------------------------------------------------------------------

_TEXT_FUNCTION_START = re.compile(r"(?:FORMAT|CONCATENATEX|CONCATENATE|UNICHAR)\s*\(", re.IGNORECASE)
_BRANCHING_START = re.compile(r"(?:IF|SWITCH)\s*\(", re.IGNORECASE)
_FORMAT_CALL = re.compile(r"\bFORMAT\s*\(", re.IGNORECASE)
_MAX_NAMED_MEASURES = 10


def _top_level_positions(code: str) -> list[tuple[int, int]]:
    """(index, depth) of every character of `code`, where depth counts open parentheses."""
    depth = 0
    out: list[tuple[int, int]] = []
    for i, ch in enumerate(code):
        if ch == ")":
            depth = max(0, depth - 1)
        out.append((i, depth))
        if ch == "(":
            depth += 1
    return out


def returns_text(expr: str) -> bool:
    """True when a measure's final result is clearly text, which needs no number format.

    Looks at what follows the last top-level RETURN (or the whole expression) and
    recognises a leading "text" literal, FORMAT/CONCATENATEX/CONCATENATE/UNICHAR, a
    top-level `&` (text concatenation) and an IF/SWITCH that calls FORMAT (FORMAT always
    returns text). Anything it cannot tell is treated as not text.
    Mirrored by returnsText in studio-ui/src/engine/clientScanner.ts.
    """
    code = _walk_dax(expr, drop_comments=True, blank="all")
    positions = _top_level_positions(code)
    tail_start = 0
    for match in re.finditer(r"\bRETURN\b", code, re.IGNORECASE):
        if positions[match.start()][1] == 0:
            tail_start = match.end()
    tail = code[tail_start:].strip()
    if not tail:
        return False
    if tail.startswith('"') or _TEXT_FUNCTION_START.match(tail):
        return True
    if _BRANCHING_START.match(tail) and _FORMAT_CALL.search(tail):
        return True
    for i, depth in _top_level_positions(tail):
        if (
            depth == 0 and tail[i] == "&"
            and (i == 0 or tail[i - 1] != "&")
            and (i + 1 >= len(tail) or tail[i + 1] != "&")
        ):
            return True
    return False


def check_missing_format_string(report: CanonicalReport) -> list[RuleFinding]:
    """D006 — Detect visible measures with no format string, one finding per table.

    Skips hidden measures, measures with a dynamic format string (formatStringDefinition)
    and measures that clearly return text. A measure that returns a date, a percentage
    or a count shows as a bare number without a format, but the model does not record
    the return type, so this stays a heuristic.

    Confidence: 60%.
    """
    by_table: dict[str, list[str]] = {}
    for measure in report.dax.measures:
        if measure.hidden or measure.format_string or measure.dynamic_format:
            continue
        if returns_text(measure.expression):
            continue
        by_table.setdefault(measure.table, []).append(measure.name)

    findings: list[RuleFinding] = []
    for table, names in by_table.items():
        shown = ", ".join(f"'{n}'" for n in names[:_MAX_NAMED_MEASURES])
        more = f" and {len(names) - _MAX_NAMED_MEASURES} more" if len(names) > _MAX_NAMED_MEASURES else ""
        findings.append(new_finding(
            "DAX_MISSING_FORMAT_STRING",
            evidence=(
                f"Table '{table}': {len(names)} visible measure(s) have no format string: "
                f"{shown}{more}"
            ),
            location=f"Table: {table}",
            metadata={"measures": names},
        ))
    return findings


# ---------------------------------------------------------------------------
# D007 — Division with the "/" operator
# ---------------------------------------------------------------------------

# A divisor that is a plain number (`/ 100`, `/ 1000.0`, `/ 1e6`) cannot be zero or blank, so it is fine.
# Anything else (`/ [Cost]`, `/ (a + b)`, `/ COUNTROWS(...)`) can be, and then `/` returns
# infinity or NaN where DIVIDE() would return a blank. Mirrored by the same pattern in
# studio-ui/src/engine/clientScanner.ts.
_FIXED_NUMBER_DIVISOR = re.compile(r"\s*(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?(?![\w\[(.'\"])")


def count_unsafe_divisions(expression: str) -> int:
    """Number of `/` operators whose divisor is not a plain number.

    Comments, text literals and names are blanked first, so a `/` inside them is not counted.
    """
    code = _walk_dax(expression, drop_comments=True, blank="all")
    count = 0
    for match in re.finditer("/", code):
        if not _FIXED_NUMBER_DIVISOR.match(code, match.end()):
            count += 1
    return count


def check_division_operator(report: CanonicalReport) -> list[RuleFinding]:
    """D007 — Detect measures that divide with `/` by something that can be zero or blank.

    `/` returns infinity or NaN on a zero divisor, which shows in a visual as an error value or
    an odd number. DIVIDE() returns a blank (or a value you choose) instead, and handles the
    check in one call.

    Confidence: 70% (the `/` is certain; whether the divisor can be zero is not known, and a
    measure that guards the divisor with IF or a filter is fine).
    """
    findings: list[RuleFinding] = []
    for measure in report.dax.measures:
        count = count_unsafe_divisions(measure.expression)
        if count:
            findings.append(new_finding(
                "DAX_DIVISION_OPERATOR",
                evidence=(
                    f"Measure '{measure.name}' [{measure.table}]: "
                    f"{count} division(s) with '/' by something that is not a fixed number"
                ),
                location=f"Measure: {measure.name}",
            ))
    return findings


# ---------------------------------------------------------------------------
# D008 — Deeply nested IF
# ---------------------------------------------------------------------------

MAX_IF_DEPTH = 4
_IF_OR_PAREN = re.compile(r"\bIF\s*\(|\(|\)", re.IGNORECASE)


def max_if_depth(expression: str) -> int:
    """Deepest nesting of IF() calls, counting an IF inside another IF's arguments.

    Comments, text literals and names are blanked first. Mirrored by maxIfDepth in
    studio-ui/src/engine/clientScanner.ts.
    """
    code = _walk_dax(expression, drop_comments=True, blank="all")
    stack: list[bool] = []   # one entry per open parenthesis; True when it opened an IF(
    depth = best = 0
    for match in _IF_OR_PAREN.finditer(code):
        token = match.group(0)
        if token == ")":
            if stack and stack.pop():
                depth -= 1
        else:
            is_if = token != "("
            stack.append(is_if)
            if is_if:
                depth += 1
                best = max(best, depth)
    return best


def check_deep_nested_if(report: CanonicalReport) -> list[RuleFinding]:
    """D008 — Detect measures that nest IF() four or more levels deep.

    A long chain of nested IF() is hard to read and to change safely. SWITCH() states the same
    branches flat, and SWITCH(TRUE(), ...) handles ranges.

    Confidence: 75% (the depth is exact; whether a restructure is worth it is a judgement).
    """
    findings: list[RuleFinding] = []
    for measure in report.dax.measures:
        depth = max_if_depth(measure.expression)
        if depth >= MAX_IF_DEPTH:
            findings.append(new_finding(
                "DAX_DEEP_NESTED_IF",
                evidence=(
                    f"Measure '{measure.name}' [{measure.table}]: "
                    f"IF() is nested {depth} levels deep (threshold: {MAX_IF_DEPTH})"
                ),
                location=f"Measure: {measure.name}",
            ))
    return findings


# ---------------------------------------------------------------------------
# D009 — SUMMARIZE used to add columns
# ---------------------------------------------------------------------------

_SUMMARIZE_CALL = re.compile(r"\bSUMMARIZE\s*\(", re.IGNORECASE)
# SUMMARIZE is the one function that can name subtotal columns, so a call that uses these is legitimate.
_SUBTOTAL_FUNCTIONS = re.compile(r"\b(?:ISSUBTOTAL|ROLLUP|ROLLUPGROUP|ROLLUPADDISSUBTOTAL)\b", re.IGNORECASE)


def count_summarize_expression_columns(expression: str) -> int:
    """Number of "name", expression pairs that SUMMARIZE() calls add, outside subtotal calls.

    Counts the top-level text-literal arguments of every SUMMARIZE( call after its table argument.
    Comments, text literals and names are blanked first so only the call structure is read.
    Mirrored by countSummarizeExpressionColumns in studio-ui/src/engine/clientScanner.ts.
    """
    code = _walk_dax(expression, drop_comments=True, blank="all")
    total = 0
    for match in _SUMMARIZE_CALL.finditer(code):
        i = start = match.end()
        depth = 1
        args: list[str] = []
        while i < len(code):
            ch = code[i]
            if ch == "(":
                depth += 1
            elif ch == ")":
                depth -= 1
                if depth == 0:
                    break
            elif ch == "," and depth == 1:
                args.append(code[start:i])
                start = i + 1
            i += 1
        args.append(code[start:i])
        if _SUBTOTAL_FUNCTIONS.search(code[match.end():i]):
            continue
        total += sum(1 for arg in args[1:] if arg.strip().startswith('"'))
    return total


def check_summarize_expression_columns(report: CanonicalReport) -> list[RuleFinding]:
    """D009 — Detect SUMMARIZE() calls that add calculated columns.

    SUMMARIZE is meant for grouping. Adding "name", expression columns inside it can be slower and,
    in some filter contexts, return wrong numbers. ADDCOLUMNS(SUMMARIZE(...), "name", expression)
    or SUMMARIZECOLUMNS says the same thing safely. A call that uses ISSUBTOTAL or ROLLUP is left
    alone, because SUMMARIZE is the right tool for subtotals.

    Confidence: 80% (the pattern is certain; the practical harm depends on the model).
    """
    findings: list[RuleFinding] = []
    for measure in report.dax.measures:
        added = count_summarize_expression_columns(measure.expression)
        if added:
            findings.append(new_finding(
                "DAX_SUMMARIZE_EXPRESSION_COLUMNS",
                evidence=(
                    f"Measure '{measure.name}' [{measure.table}]: "
                    f"SUMMARIZE() adds {added} column(s) with a name and an expression"
                ),
                location=f"Measure: {measure.name}",
            ))
    return findings


# ---------------------------------------------------------------------------
# D010 — HASONEVALUE followed by VALUES of the same column
# ---------------------------------------------------------------------------

_HASONEVALUE_CALL = re.compile(r"\bHASONEVALUE\s*\(\s*([^()]+?)\s*\)", re.IGNORECASE)
_VALUES_CALL = re.compile(r"\b(?:VALUES|DISTINCT)\s*\(\s*([^()]+?)\s*\)", re.IGNORECASE)


def hasonevalue_values_columns(expression: str) -> list[str]:
    """Columns the expression tests with HASONEVALUE and then reads with VALUES or DISTINCT.

    Names are kept (only text literals and comments are blanked), and compared ignoring case and
    spaces. Returned in order of appearance, each once, as written in the HASONEVALUE call.
    Mirrored by hasOneValueValuesColumns in studio-ui/src/engine/clientScanner.ts.
    """
    code = _walk_dax(expression, drop_comments=True, blank="strings")

    def key(ref: str) -> str:
        return re.sub(r"\s+", "", ref).lower()

    read = {key(m.group(1)) for m in _VALUES_CALL.finditer(code)}
    out: list[str] = []
    seen: set[str] = set()
    for match in _HASONEVALUE_CALL.finditer(code):
        ref = re.sub(r"\s+", " ", match.group(1)).strip()
        k = key(ref)
        if k in read and k not in seen:
            seen.add(k)
            out.append(ref)
    return out


def check_hasonevalue_values(report: CanonicalReport) -> list[RuleFinding]:
    """D010 — Detect HASONEVALUE(col) followed by VALUES(col) in one measure.

    The pair means "if the column has one value, return it", which SELECTEDVALUE(col) does in one
    call, shorter and without evaluating VALUES when it is not needed.

    Confidence: 75% (the pair is certain; the two calls may not feed each other).
    """
    findings: list[RuleFinding] = []
    for measure in report.dax.measures:
        columns = hasonevalue_values_columns(measure.expression)
        if columns:
            findings.append(new_finding(
                "DAX_HASONEVALUE_VALUES",
                evidence=(
                    f"Measure '{measure.name}' [{measure.table}]: "
                    f"HASONEVALUE and VALUES on {', '.join(columns)}"
                ),
                location=f"Measure: {measure.name}",
            ))
    return findings


# ---------------------------------------------------------------------------
# Rule registry
# ---------------------------------------------------------------------------

DAX_RULES = [
    check_suspicious_dax,
    check_excessive_calc_columns,
    check_duplicate_measures,
    check_unused_measures,
    check_iferror_usage,
    check_missing_format_string,
    check_division_operator,
    check_deep_nested_if,
    check_summarize_expression_columns,
    check_hasonevalue_values,
]
