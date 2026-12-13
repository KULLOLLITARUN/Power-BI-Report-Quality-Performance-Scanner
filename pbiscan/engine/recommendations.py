"""Recommendation registry — manually reviewed text for every v1 rule.

All entries have been reviewed for Power BI / DAX semantic correctness
per Contract 4 of the build specification.

Structure per entry:
    rule_id → {
        "title":          short display title (≤60 chars)
        "issue":          one-sentence description of the detected condition
        "impact":         why this matters in Power BI (2–4 sentences)
        "recommendation": what the developer should review or do (2–4 sentences)
    }

Do NOT:
  - generate recommendations dynamically
  - allow arbitrary prose from rule functions
  - add entries without manual review
"""
from __future__ import annotations

RECOMMENDATIONS: dict[str, dict[str, str]] = {

    # ------------------------------------------------------------------
    # MODEL rules
    # ------------------------------------------------------------------

    "MODEL_BIDIRECTIONAL": {
        "title": "Bi-directional relationship detected",
        "issue": (
            "A relationship uses bidirectional cross-filter propagation."
        ),
        "impact": (
            "Bidirectional propagation can increase model complexity, make "
            "filter behaviour harder to reason about, and may introduce "
            "ambiguous filter paths when multiple such relationships exist "
            "in the same model. It can also create circular dependency "
            "risks in larger schemas."
        ),
        "recommendation": (
            "Review whether bidirectional filtering is intentionally required "
            "for this relationship. Prefer single-direction filtering where "
            "possible. If bidirectional filtering is needed for specific "
            "measures, consider using CROSSFILTER() within those measures "
            "rather than enabling it at the relationship level."
        ),
    },

    "MODEL_MANY_TO_MANY": {
        "title": "Many-to-many relationship detected",
        "issue": (
            "A relationship has many-to-many (M:M) cardinality."
        ),
        "impact": (
            "Many-to-many relationships can produce unexpected aggregation "
            "behaviour, make DAX more difficult to write correctly, and may "
            "degrade query performance when large fact tables are involved. "
            "They are sometimes used intentionally (e.g. shared dimension "
            "patterns) but require careful validation."
        ),
        "recommendation": (
            "Review whether the many-to-many cardinality is intentionally "
            "required. Consider whether an intermediate bridge table or a "
            "shared dimension table would produce clearer model semantics. "
            "Validate that measure results are correct when this relationship "
            "is active."
        ),
    },

    "MODEL_NO_DATE_TABLE": {
        "title": "Potential date dimension concern",
        "issue": (
            "No table appears to be marked or identified as a date dimension "
            "in the model."
        ),
        "impact": (
            "Without a proper date table, Power BI cannot use optimised "
            "time-intelligence functions correctly. Auto date/time may be "
            "active, which increases model size and can produce unexpected "
            "hierarchy behaviour. pbiscan reads only the model file, so this "
            "is a guess from table names and column categories, not a check of "
            "your data. Actual impact depends on report requirements."
        ),
        "recommendation": (
            "Review whether the model contains a dedicated date dimension "
            "table. If it does, ensure it is marked as a Date Table via "
            "Table Tools → Mark as Date Table in Power BI Desktop. Consider "
            "disabling Auto date/time in File → Options if a manual date "
            "table is in use."
        ),
    },

    "MODEL_HIGH_CARDINALITY": {
        "title": "Potential high-cardinality column",
        "issue": (
            "A column shows structural signals suggesting high cardinality "
            "(string type, unique-value indicators, identifier-like naming, "
            "not participating in a relationship)."
        ),
        "impact": (
            "High-cardinality text columns can significantly increase the "
            "VertiPaq dictionary size and overall model memory footprint. "
            "pbiscan reads only the model file, so this is a guess from the "
            "column's type and properties, not a count of its distinct values. "
            "Confirm the real memory cost with VertiPaq Analyzer or DAX Studio."
        ),
        "recommendation": (
            "Review whether this column needs to be imported into the model. "
            "If it is used only as a unique row identifier, consider excluding "
            "it from the import query. If it must be present, evaluate whether "
            "the data type can be changed to an integer surrogate key, which "
            "compresses significantly better than strings."
        ),
    },

    "MODEL_ONE_TO_ONE_RELATIONSHIP": {
        "title": "One-to-one relationship",
        "issue": (
            "Two tables are joined by a relationship with one-to-one cardinality."
        ),
        "impact": (
            "Two tables that match one row to one row usually describe the same "
            "thing. Keeping them apart adds a relationship, and every visual that "
            "uses columns from both pays for the join. Confidence is 65% because "
            "some one-to-one links are deliberate, for example a table of "
            "sensitive columns kept apart for security, or a very wide table "
            "split by how often each half refreshes."
        ),
        "recommendation": (
            "Consider merging the two tables into one, in Power Query or at the "
            "source, so the model holds a single table and no relationship. Keep "
            "them separate only when there is a reason, such as row-level "
            "security on one of them, and suppress this finding when so."
        ),
    },

    "MODEL_UNUSED_INACTIVE_RELATIONSHIP": {
        "title": "Inactive relationship that no measure uses",
        "issue": (
            "A relationship is inactive and no USERELATIONSHIP() call in the "
            "project names it."
        ),
        "impact": (
            "An inactive relationship does nothing until a measure switches it "
            "on with USERELATIONSHIP(). One that nothing names adds clutter to "
            "the model diagram and confuses the next person who edits it. "
            "Confidence is 75% because pbiscan reads only this project: another "
            "report, an Excel workbook or a query tool that uses the same model "
            "can call USERELATIONSHIP() on it."
        ),
        "recommendation": (
            "If nothing needs it, delete the relationship. If a measure should "
            "use it, add USERELATIONSHIP() to that measure, for example "
            "CALCULATE([Sales], USERELATIONSHIP(Sales[ShipDate], "
            "Calendar[Date])). Keep it, and suppress this finding, when "
            "another report uses it."
        ),
    },

    "M_LOCAL_OR_NETWORK_SOURCE": {
        "title": "Network share or local server in a data source",
        "issue": (
            "A table partition expression reads from a network share (a "
            "UNC path, such as one starting with two backslashes and a server name) or from a database server on this machine "
            "(localhost, 127.0.0.1, (local) or .)."
        ),
        "impact": (
            "These sources work on the author's machine, but a refresh in the "
            "Power BI service needs an on-premises data gateway that can reach "
            "the share, or that runs on the server itself. Without one, "
            "scheduled refresh fails. Confidence is 70% because a gateway "
            "setup makes both valid."
        ),
        "recommendation": (
            "Check that the gateway for this dataset can reach the share or "
            "server. If the data should not depend on a gateway, move it to a "
            "cloud source such as SharePoint, OneDrive or a hosted database. "
            "Use a parameter for the server or path so each environment can "
            "set its own, and suppress this finding where the gateway is "
            "intended."
        ),
    },

    "MODEL_FACT_TO_FACT": {
        "title": "Potential fact-to-fact relationship",
        "issue": (
            "A relationship between two tables shows structural signals "
            "suggesting both may be fact tables (both contain measures and "
            "neither has a dimension naming pattern)."
        ),
        "impact": (
            "Direct fact-to-fact relationships bypass standard star-schema "
            "conventions and can create filter context ambiguity or many-to-many "
            "evaluation overhead. This is a heuristic detection (60% confidence) — "
            "transactional or snapshot bridge tables may legitimately connect facts."
        ),
        "recommendation": (
            "Review the relationship and confirm the intended architectural role "
            "of each table. If both represent transactional facts, consider "
            "introducing a shared conforming dimension or bridge table to mediate "
            "filter propagation cleanly. Validate measure results to ensure correct context."
        ),
    },

    "M_HARDCODED_DATA_SOURCE": {
        "title": "Hardcoded local file path in Power Query data source",
        "issue": (
            "A table partition expression references a hardcoded local machine file path."
        ),
        "impact": (
            "Hardcoding local developer file paths (e.g. C:\\Users\\... or Desktop/Downloads) "
            "prevents scheduled dataset refreshes in the Power BI Service, breaks CI/CD deployment pipelines, "
            "and causes immediate refresh failures when the project is opened on another developer's workstation."
        ),
        "recommendation": (
            "Parameterize the file path using a Power Query parameter, or migrate the data source "
            "to a shared enterprise cloud location such as SharePoint, Azure Blob Storage, Azure SQL, "
            "or OneDrive for Business with configured Gateway credentials."
        ),
    },

    "MODEL_AUTO_DATETIME_BLOAT": {
        "title": "Auto Date/Time feature enabled generating hidden tables",
        "issue": (
            "The model has Power BI's default Auto Date/Time feature enabled, causing hidden local date tables to be generated for every datetime column."
        ),
        "impact": (
            "Each datetime column creates an independent hidden physical date table and hierarchy in VertiPaq memory. "
            "In models with multiple datetime columns or high row counts, this causes silent memory bloat, increases PBIX file size, "
            "and prevents building standard time intelligence measures against a single centralized Date dimension."
        ),
        "recommendation": (
            "Disable 'Auto Date/Time' under File > Options and settings > Options > Current File > Data Load. "
            "Build and mark a single centralized Date dimension table (Calendar) and relate all fact datetime columns to it."
        ),
    },

    # ------------------------------------------------------------------
    # DAX rules
    # ------------------------------------------------------------------

    "DAX_SUSPICIOUS_PATTERN": {
        "title": "Suspicious DAX pattern detected",
        "issue": (
            "A measure expression contains a DAX pattern commonly associated "
            "with potential performance concerns."
        ),
        "impact": (
            "These patterns warrant review but cannot be confirmed as "
            "performance bottlenecks without runtime analysis. Context and data "
            "cardinality matter — not every flagged pattern degrades query speed. "
            "Confidence is intentionally capped at ≤65% as only DAX Studio Server "
            "Timings can confirm actual VertiPaq engine scan costs."
        ),
        "recommendation": (
            "Review the flagged measure expression. Consider whether FILTER(ALL(...)) "
            "can be simplified using CALCULATE with predicate arguments, "
            "or whether EARLIER() can be replaced with a VAR/RETURN pattern. "
            "Check nested CALCULATE() calls for unintended context-transition side effects."
        ),
    },

    "DAX_EXCESSIVE_CALC_COLUMNS": {
        "title": "Excessive calculated columns on table",
        "issue": (
            "A table contains more calculated columns than the configured "
            "threshold."
        ),
        "impact": (
            "Calculated columns are materialised at refresh time and stored "
            "in VertiPaq compressed memory. A large number increases refresh "
            "duration, model size, and can reduce VertiPaq compression "
            "efficiency on adjacent columns."
        ),
        "recommendation": (
            "Review whether calculated columns can be moved upstream to the "
            "data source (Power Query / SQL / dataflow) where they are "
            "computed before import. Prefer DAX measures over calculated "
            "columns for values used only in report visuals."
        ),
    },

    "DAX_DUPLICATE_MEASURE": {
        "title": "Duplicate measure logic detected",
        "issue": (
            "Two or more measures have normalised expressions that are "
            "identical, indicating possible duplicate logic."
        ),
        "impact": (
            "Duplicate measure logic creates maintenance overhead — updating "
            "business rules requires updating all copies. It may also cause "
            "confusion for report authors navigating the field list. Confidence "
            "is 90% as normalisation may occasionally produce false positives."
        ),
        "recommendation": (
            "Review the flagged measures. If they are genuinely identical, "
            "consider consolidating into a single canonical measure and "
            "removing the duplicate. Be cautious — table placement, naming "
            "conventions, or display folder requirements may legitimately "
            "justify separate measures with the same logic."
        ),
    },

    "DAX_IFERROR_USAGE": {
        "title": "IFERROR or ISERROR used in a measure",
        "issue": (
            "A measure calls IFERROR() or ISERROR() to catch an error."
        ),
        "impact": (
            "These functions make the engine evaluate their argument and then "
            "check it for an error, which can slow a measure down on large "
            "tables. They also hide errors that may point at bad data or wrong "
            "logic. Confidence is 90% because some uses, such as guarding a "
            "conversion, are intentional."
        ),
        "recommendation": (
            "Test for the specific case instead. Use DIVIDE() for division, "
            "ISBLANK() or an IF() on the input for missing values, and "
            "fix the cause of a conversion error where you can. Keep "
            "IFERROR() only where the error cannot be tested for in advance."
        ),
    },

    "DAX_MISSING_FORMAT_STRING": {
        "title": "Measures without a format string",
        "issue": (
            "A table has visible measures with no format string."
        ),
        "impact": (
            "Without a format string a measure shows as a raw number in every "
            "visual: no thousands separators, no percent sign, no currency, and "
            "whatever decimals the engine returns. Each report author then has "
            "to format it again by hand, and they may not all choose the same "
            "format. Confidence is 60% because the model does not record what a "
            "measure returns, so a measure that returns text or a date may be "
            "listed here by mistake."
        ),
        "recommendation": (
            "Set a format string on each listed measure that returns a number, "
            "for example #,0 for a count or 0.0% for a ratio, in Measure tools "
            "or in the model file. Measures that return text need none; hide a "
            "helper measure that is not meant for reports, or suppress this "
            "finding for a table where unformatted numbers are intended."
        ),
    },

    "DAX_DIVISION_OPERATOR": {
        "title": "Division with the / operator",
        "issue": (
            "A measure divides with the / operator by something that is not a "
            "fixed number."
        ),
        "impact": (
            "If the divisor is zero, / returns infinity or NaN, which shows in a "
            "visual as an error value or an odd number, and one such value can "
            "spoil a total. DIVIDE() returns a blank, or a value you choose, "
            "instead. Confidence is 70% because pbiscan cannot tell whether the "
            "divisor can be zero, and a measure that already guards it is fine."
        ),
        "recommendation": (
            "Use DIVIDE(numerator, denominator) or DIVIDE(numerator, denominator, "
            "alternate_result). Division by a fixed number such as 100 can stay "
            "as it is. If the measure already guards the divisor, suppress this "
            "finding."
        ),
    },

    "DAX_DEEP_NESTED_IF": {
        "title": "IF nested four or more levels deep",
        "issue": (
            "A measure nests IF() calls four or more levels deep."
        ),
        "impact": (
            "A long chain of nested IF() is hard to read, and a change to one "
            "branch is easy to get wrong. It also hides the intent: the branches "
            "are usually a flat list of conditions. Confidence is 75% because the "
            "depth is exact but a restructure is a judgement call."
        ),
        "recommendation": (
            "Rewrite the chain with SWITCH(). Use SWITCH(TRUE(), condition1, "
            "result1, condition2, result2, ..., else_result) for ranges, or "
            "SWITCH(expression, value1, result1, ...) to match exact values. Move "
            "repeated sub-expressions into VAR so each is written once."
        ),
    },

    "DAX_SUMMARIZE_EXPRESSION_COLUMNS": {
        "title": "SUMMARIZE used to add columns",
        "issue": (
            "A measure calls SUMMARIZE() with extra \"name\", expression "
            "arguments, so SUMMARIZE both groups and calculates."
        ),
        "impact": (
            "SUMMARIZE is meant for grouping. Adding calculated columns inside "
            "it can be slower and, in some filter contexts, return wrong "
            "numbers, because the expressions are evaluated in a way that is "
            "easy to misread. Confidence is 80% because the pattern is certain "
            "but the harm depends on the model."
        ),
        "recommendation": (
            "Group with SUMMARIZE and add the columns with ADDCOLUMNS: "
            "ADDCOLUMNS(SUMMARIZE(Table, Table[Column]), \"Name\", expression). "
            "SUMMARIZECOLUMNS is another option in a measure that is not "
            "evaluated in a filter context. Calls that use ISSUBTOTAL or ROLLUP "
            "are not flagged."
        ),
    },

    "DAX_HASONEVALUE_VALUES": {
        "title": "HASONEVALUE and VALUES can be SELECTEDVALUE",
        "issue": (
            "A measure tests a column with HASONEVALUE() and then reads it with "
            "VALUES() or DISTINCT()."
        ),
        "impact": (
            "That pair means \"if the column has one value, return it\", which "
            "SELECTEDVALUE() does in one call. The longer form is harder to read "
            "and easier to get subtly wrong. Confidence is 75% because the two "
            "calls may not feed each other."
        ),
        "recommendation": (
            "Replace IF(HASONEVALUE(col), VALUES(col), alternate) with "
            "SELECTEDVALUE(col, alternate)."
        ),
    },

    "DAX_UNUSED_MEASURE": {
        "title": "Potentially unused measure",
        "issue": (
            "A measure does not appear to be used by any report visual and "
            "is not transitively referenced by any other measure in this PBIP project."
        ),
        "impact": (
            "Unused measures add cognitive clutter to the field list and "
            "increase model maintenance surface area. They are compiled at refresh "
            "time even if never rendered."
        ),
        "recommendation": (
            "Verify whether the measure is referenced in external tools (e.g. "
            "Analyze in Excel, XMLA endpoints, paginated reports, or downstream "
            "thin reports) or bookmarks. If it is genuinely unreferenced, consider "
            "deprecating or removing it. Confidence is 95% within this PBIP artifact — "
            "confirm external consumption before deleting."
        ),
    },

    # ------------------------------------------------------------------
    # REPORT rules
    # ------------------------------------------------------------------

    "REPORT_VISUAL_BLOAT": {
        "title": "Excessive visuals on page",
        "issue": (
            "A report page contains more visuals than the configured threshold."
        ),
        "impact": (
            "Pages with many visuals issue more DAX queries per render, "
            "increasing initial load time and interaction latency. Dense "
            "pages also reduce readability and can overwhelm report consumers."
        ),
        "recommendation": (
            "Review the page layout and consider splitting content across "
            "multiple focused pages. Use bookmarks or drill-through pages "
            "to surface detail on demand rather than displaying everything "
            "simultaneously. A tooltip page pattern can also reduce density."
        ),
    },

    "REPORT_SLICER_BLOAT": {
        "title": "Excessive slicers on page",
        "issue": (
            "A report page contains more slicers than the configured threshold."
        ),
        "impact": (
            "Each slicer issues its own DAX query on page load and on every "
            "cross-filter interaction. Pages with many slicers produce high "
            "query volumes, increasing render time and Premium / Fabric "
            "capacity utilisation."
        ),
        "recommendation": (
            "Consider consolidating slicers using a collapsible filter pane, "
            "a dedicated slicer page with bookmarks, or a pop-out panel "
            "pattern. Review whether all slicers are necessary or whether "
            "some filters can be applied at the page or report level instead."
        ),
    },

    "REPORT_MISSING_MEASURE": {
        "title": "Visual uses a measure the model does not have",
        "issue": (
            "A visual or page filter uses a measure that no longer exists in the "
            "semantic model, and no report-level measure has that name either."
        ),
        "impact": (
            "Power BI cannot resolve a field that is not in the model. A visible visual "
            "shows \"Something's wrong with one or more fields\" instead of data, and a "
            "hidden visual fails the same way when it is revealed, for example by a "
            "bookmark or button. The measure was most likely deleted or renamed in the "
            "model while the report kept the old name. pbiscan's other checks do not "
            "catch this, so the report can look healthy in a scan while a visual is broken."
        ),
        "recommendation": (
            "Open the report in Power BI Desktop and select the affected visual. "
            "Either re-point it to the measure it should use, or restore the measure "
            "in the model. If the measure was renamed, use the new name. If it is a "
            "report-level measure, check that the report's reportExtensions.json is "
            "part of this project."
        ),
    },

    "REPORT_EMPTY_PAGE": {
        "title": "Page with no visuals",
        "issue": (
            "A visible report page contains no visuals."
        ),
        "impact": (
            "Readers can open a blank page, which looks unfinished and adds a "
            "tab to the report for nothing. It is usually a leftover from "
            "editing. Confidence is 85% because a blank page can be a "
            "placeholder on purpose."
        ),
        "recommendation": (
            "Delete the page if it is a leftover. If it is a placeholder for "
            "later, hide it until it has content. A tooltip or drill-through "
            "page that is empty by mistake needs its visuals added."
        ),
    },

    "REPORT_MISSING_COLUMN": {
        "title": "Visual uses a column the table does not have",
        "issue": (
            "A visual or page filter uses a column that no longer exists in its "
            "table in the semantic model."
        ),
        "impact": (
            "Power BI cannot resolve a field that is not in the model. A visible visual "
            "shows \"Something's wrong with one or more fields\" instead of data, and a "
            "hidden visual fails the same way when it is revealed, for example by a "
            "bookmark or button. The column was most likely deleted or renamed in the "
            "model, or in the query that loads it, while the report kept the old name. "
            "A filter on a missing column stops filtering without a clear sign that "
            "anything is wrong."
        ),
        "recommendation": (
            "Open the report in Power BI Desktop and select the affected visual or filter. "
            "Either re-point it to the column it should use, or restore the column in the "
            "model. If the column was renamed, use the new name. If the project holds "
            "several versions of the model, check that this report points at the right one."
        ),
    },
}


# Shown wherever `pbiscan fix` proposes deleting a measure (CLI, JSON/Markdown
# plans, MCP plan_remediation).
UNUSED_MEASURE_SCOPE_WARNING = (
    "Unused in this report is not the same as unused in the model. pbiscan only "
    "sees this PBIP project: other reports, Analyze in Excel workbooks, paginated "
    "reports and XMLA or API clients that use the same semantic model are invisible "
    "to it. Confirm each measure is not used elsewhere before deleting it."
)


def get_recommendation(rule_id: str) -> dict[str, str]:
    """Return the recommendation entry for a given rule_id.

    Raises KeyError if rule_id is not registered.
    This is intentional: unreviewed rules must not silently emit empty text.
    """
    if rule_id not in RECOMMENDATIONS:
        raise KeyError(
            f"No recommendation registered for rule_id '{rule_id}'. "
            "All v1 rule IDs must have a manually reviewed entry in "
            "engine/recommendations.py before they can emit findings."
        )
    return RECOMMENDATIONS[rule_id]
