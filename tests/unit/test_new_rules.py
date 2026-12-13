"""Edge cases for D007 (division), D008 (nested IF), D009 (SUMMARIZE), D010 (HASONEVALUE), M009 (one-to-one),
M010 (unused inactive relationship) and R005 (empty page).

The same DAX cases are checked in studio-ui/src/engine/clientScanner.test.ts, so the two
engines cannot drift apart on them.
"""
from __future__ import annotations

import pytest

from pbiscan.canonical.model import CanonicalReport, Page, Relationship, Visual
from pbiscan.rules.dax import (
    count_summarize_expression_columns,
    count_unsafe_divisions,
    hasonevalue_values_columns,
    max_if_depth,
)
from pbiscan.rules.model import activated_relationships, check_one_to_one, check_unused_inactive_relationships
from pbiscan.rules.report import check_empty_pages

DIVISION_CASES = [
    ("[A] / [B]", 1),
    ("[A]/[B]", 1),
    ("[A] /\n [B]", 1),
    ("([A] - [B]) / (1 + [C])", 1),
    ("[A] / [B] + [C] / [D]", 2),
    ("[A] / COUNTROWS(Sales)", 1),
    ("[A] / 100", 0),
    ("[A] / 2.5 * 3", 0),
    ("[A] / .5", 0),
    ("[A] / 1e6", 0),                # scientific notation is a fixed number
    ("[A] / 2.5E-3", 0),
    ("[A] / 1e6x", 1),               # not a number once a letter follows
    ("DIVIDE([A], [B])", 0),
    ("[A] // / [B]", 0),            # the / is inside a line comment
    ("[A] -- / [B]", 0),            # same, with the -- comment style
    ("/* / [B] */ [A]", 0),         # inside a block comment
    ('"a/b" & [A]', 0),             # inside a text literal
    ("[a/b] + [A]", 0),             # inside a column or measure name
    ("'Dim/Date'[Year] + 1", 0),    # inside a table name
]

IF_CASES = [
    ("IF(a, 1, 2)", 1),
    ("IF(a, 1, 2) + IF(b, 1, 2)", 1),
    ("IF(a, 1, IF(b, 2, 3))", 2),
    ("IF(a, 1, IF(b, 2, IF(c, 3, IF(d, 4, 5))))", 4),
    ("IF(a, IF(b, IF(c, IF(d, 1, 2), 3), 4), 5)", 4),
    ("IF(a, IF(b, 1, 2), IF(c, 3, IF(d, 4, 5)))", 3),   # siblings do not add up
    ("IFERROR(IF(a, 1, IF(b, 2, 3)), 0)", 2),            # IFERROR is not IF
    ("IF(MAX(IF(x, 1, 2), IF(y, IF(z, 1, 2), 3)), 1, 0)", 3),
    ("SWITCH(TRUE(), a, 1, b, 2, 3)", 0),
    ('"IF(IF(IF(IF(" & IF(a, 1, 2)', 1),                 # text literal
    ("IF(a, 1, 2) // IF(IF(IF(IF(", 1),                  # comment
    ("[IF(IF(IF(IF(] + 1", 0),                           # name
    ("MODIFY(a)", 0),                                    # IF inside a longer word
]


@pytest.mark.parametrize("expression,expected", DIVISION_CASES)
def test_count_unsafe_divisions(expression, expected):
    assert count_unsafe_divisions(expression) == expected


@pytest.mark.parametrize("expression,expected", IF_CASES)
def test_max_if_depth(expression, expected):
    assert max_if_depth(expression) == expected


def _model_with(*relationships: Relationship) -> CanonicalReport:
    report = CanonicalReport()
    report.model.relationships = list(relationships)
    return report


class TestOneToOne:
    @staticmethod
    def _rel(cardinality: str, **kw) -> Relationship:
        return Relationship("A", "Id", "B", "Id", cardinality=cardinality, **kw)

    def test_flags_one_to_one(self):
        (f,) = check_one_to_one(_model_with(self._rel("oneToOne")))
        assert f.rule_id == "MODEL_ONE_TO_ONE_RELATIONSHIP"
        assert f.location == "A[Id] \u2192 B[Id]"

    def test_flags_an_inactive_one_to_one_too(self):
        assert len(check_one_to_one(_model_with(self._rel("oneToOne", is_active=False)))) == 1

    @pytest.mark.parametrize("cardinality", ["oneToMany", "manyToOne", "manyToMany"])
    def test_ignores_other_cardinalities(self, cardinality):
        assert check_one_to_one(_model_with(self._rel(cardinality))) == []


class TestEmptyPage:
    @staticmethod
    def _pages(*pages: Page) -> CanonicalReport:
        report = CanonicalReport()
        report.report.pages = list(pages)
        return report

    def test_flags_a_visible_page_with_no_visuals(self):
        (f,) = check_empty_pages(self._pages(Page(name="p1", display_name="Blank")))
        assert f.location == "Page: Blank"

    def test_ignores_a_page_with_a_visual(self):
        page = Page(name="p1", display_name="Full", visuals=[Visual(visual_type="card", page="p1")])
        assert check_empty_pages(self._pages(page)) == []

    def test_ignores_a_hidden_page(self):
        assert check_empty_pages(self._pages(Page(name="tip", display_name="Tip", visibility=1))) == []


# --- D009, D010 and M010 (the same DAX cases are in clientScanner.test.ts) -------------------------

SUMMARIZE_CASES = [
    ('SUMMARIZE(Sales, Sales[Region], "Total", SUM(Sales[Amt]))', 1),
    ('SUMMARIZE(Sales, Sales[R], "A", 1, "B", FORMAT(1, "0"))', 2),
    ("SUMMARIZE(Sales, Sales[Region])", 0),
    ('ADDCOLUMNS(SUMMARIZE(Sales, Sales[Region]), "T", 1)', 0),
    ('SUMMARIZE(Sales, ROLLUP(Sales[Region]), "T", SUM(Sales[A]), "S", ISSUBTOTAL(Sales[Region]))', 0),
    ('SUMMARIZECOLUMNS(Sales[Region], "T", 1)', 0),
    ('SUMX(SUMMARIZE(Sales, Sales[R], "A", 1), [A])', 1),
    ('SUMMARIZE(SUMMARIZE(Sales, Sales[R], "A", 1), Sales[R], "B", 2)', 2),
    ('"SUMMARIZE(x, ""a"", 1)" & 1', 0),
    ('// SUMMARIZE(a, "b", 1)\n1', 0),
]

HASONEVALUE_CASES = [
    ('IF(HASONEVALUE(Product[Name]), VALUES(Product[Name]), "x")', ["Product[Name]"]),
    ("IF(HASONEVALUE( Product[Name] ), VALUES(Product [Name] ), 1)", ["Product[Name]"]),
    ("IF(HASONEVALUE(Product[Name]), VALUES(Product[Code]), 1)", []),
    ("IF(HASONEVALUE(P[a]), DISTINCT(P[a]), IF(HASONEVALUE(P[b]), VALUES(P[b]), 0))", ["P[a]", "P[b]"]),
    ("IF(HASONEVALUE(P[a]), VALUES(P[a]), HASONEVALUE(P[a]) + VALUES(P[a]))", ["P[a]"]),
    ("SELECTEDVALUE(P[a])", []),
    ("HASONEVALUE(P[a]) // VALUES(P[a])", []),
    ('"HASONEVALUE(P[a]) VALUES(P[a])"', []),
]


@pytest.mark.parametrize("expression,expected", SUMMARIZE_CASES)
def test_count_summarize_expression_columns(expression, expected):
    assert count_summarize_expression_columns(expression) == expected


@pytest.mark.parametrize("expression,expected", HASONEVALUE_CASES)
def test_hasonevalue_values_columns(expression, expected):
    assert hasonevalue_values_columns(expression) == expected


def _pair(a: tuple[str, str], b: tuple[str, str]) -> frozenset:
    return frozenset((a, b))


class TestActivatedRelationships:
    def test_reads_plain_and_quoted_references_in_either_order(self):
        text = "USERELATIONSHIP(Sales[Date], 'Calendar'[Date]) USERELATIONSHIP('Ship Date'[Key], Orders[ShipKey])"
        assert activated_relationships([text]) == {
            _pair(("sales", "date"), ("calendar", "date")),
            _pair(("ship date", "key"), ("orders", "shipkey")),
        }

    def test_allows_line_breaks_and_extra_spaces(self):
        assert activated_relationships(["USERELATIONSHIP(\n   Sales[Date],\n  Calendar[Date])"]) == {
            _pair(("sales", "date"), ("calendar", "date"))
        }

    def test_is_case_insensitive(self):
        assert activated_relationships(["userelationship(SALES[DATE], calendar[date])"]) == {
            _pair(("sales", "date"), ("calendar", "date"))
        }

    def test_no_calls_means_nothing_is_activated(self):
        assert activated_relationships(["CALCULATE([x])", ""]) == set()

    @pytest.mark.parametrize("text", [
        "USERELATIONSHIP(Sales[Date], DateVar)",              # a variable, not a column
        "USERELATIONSHIP(Sales[Date])",                       # one argument
        '"USERELATIONSHIP(",\n"  Sales[Date],"',             # split across JSON array entries
        "USERELATIONSHIP(Sales[Date], Calendar[Date]) USERELATIONSHIP(x, y)",   # one readable, one not
    ])
    def test_a_call_it_cannot_read_gives_up_instead_of_guessing(self, text):
        assert activated_relationships([text]) is None


class TestUnusedInactiveRelationship:
    @staticmethod
    def _report(texts, unread=None, active=False):
        report = CanonicalReport()
        report.model.relationships = [Relationship("Sales", "ShipDate", "Calendar", "Date", is_active=active)]
        report.dax_search_text = texts
        report.unread_files = unread or []
        return report

    def test_flags_an_inactive_relationship_nothing_names(self):
        (f,) = check_unused_inactive_relationships(self._report(["CALCULATE([x])"]))
        assert f.location == "Sales[ShipDate] → Calendar[Date]"

    def test_quiet_when_a_call_names_it(self):
        report = self._report(["CALCULATE([x], USERELATIONSHIP(Calendar[Date], Sales[ShipDate]))"])
        assert check_unused_inactive_relationships(report) == []

    def test_ignores_an_active_relationship(self):
        assert check_unused_inactive_relationships(self._report([], active=True)) == []

    def test_does_nothing_when_a_file_could_not_be_read(self):
        assert check_unused_inactive_relationships(self._report([], unread=["x.tmdl"])) == []

    def test_does_nothing_when_a_call_is_unreadable(self):
        assert check_unused_inactive_relationships(self._report(["USERELATIONSHIP(a, b)"])) == []

    @pytest.mark.parametrize("table", ["LocalDateTable_1a2b", "DateTableTemplate_9f", "localdatetable_x"])
    def test_skips_relationships_to_auto_date_tables(self, table):
        report = self._report([])
        report.model.relationships = [Relationship("Sales", "OrderDate", table, "Date", is_active=False)]
        assert check_unused_inactive_relationships(report) == []
