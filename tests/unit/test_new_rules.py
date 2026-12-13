"""Edge cases for D007 (division), D008 (nested IF), M009 (one-to-one) and R005 (empty page).

The same DAX cases are checked in studio-ui/src/engine/clientScanner.test.ts, so the two
engines cannot drift apart on them.
"""
from __future__ import annotations

import pytest

from pbiscan.canonical.model import CanonicalReport, Page, Relationship, Visual
from pbiscan.rules.dax import count_unsafe_divisions, max_if_depth
from pbiscan.rules.model import check_one_to_one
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
