"""Unit tests for DaxDependencyGraph (canonical/dax_graph.py)."""
from __future__ import annotations
from pbiscan.canonical.model import DaxDictionary, Measure, CalculatedColumn
from pbiscan.canonical.dax_graph import build_dax_graph


class TestDaxDependencyGraph:
    def test_empty_graph(self):
        dax = DaxDictionary()
        graph = build_dax_graph(dax)
        assert len(graph.nodes) == 0
        assert graph.references("NonExistent") == set()
        assert graph.referenced_by("NonExistent") == set()
        assert graph.transitive_references("NonExistent") == set()
        assert graph.transitive_referenced_by("NonExistent") == set()
        assert not graph.is_reachable_from_visual("NonExistent", {"SomeVisual"})
        assert graph.find_cycles() == []

    def test_direct_single_hop_references(self):
        m1 = Measure(name="Base Revenue", table="Sales", expression="SUM(Sales[Amount])")
        m2 = Measure(name="Tax Amount", table="Sales", expression="[Base Revenue] * 0.1")
        dax = DaxDictionary(measures=[m1, m2])
        graph = build_dax_graph(dax)

        assert graph.references("Tax Amount") == {"Base Revenue"}
        assert graph.references("Base Revenue") == set()

        assert graph.referenced_by("Base Revenue") == {"Tax Amount"}
        assert graph.referenced_by("Tax Amount") == set()

    def test_multi_hop_transitive_references(self):
        # Chain: A <- B <- C (C references B references A)
        m_a = Measure(name="Base Margin", table="Sales", expression="SUM(Sales[Profit])")
        m_b = Measure(name="Net Margin", table="Sales", expression="[Base Margin] - 50")
        m_c = Measure(name="Margin Pct", table="Sales", expression="DIVIDE([Net Margin], 100)")
        m_unrelated = Measure(name="Headcount", table="HR", expression="COUNTROWS(Employees)")

        dax = DaxDictionary(measures=[m_a, m_b, m_c, m_unrelated])
        graph = build_dax_graph(dax)

        # Outgoing transitive references from Margin Pct
        assert graph.transitive_references("Margin Pct") == {"Net Margin", "Base Margin"}
        assert graph.transitive_references("Net Margin") == {"Base Margin"}
        assert graph.transitive_references("Base Margin") == set()

        # Incoming transitive references to Base Margin
        assert graph.transitive_referenced_by("Base Margin") == {"Net Margin", "Margin Pct"}
        assert graph.transitive_referenced_by("Net Margin") == {"Margin Pct"}
        assert graph.transitive_referenced_by("Margin Pct") == set()

        # Unrelated measure
        assert graph.transitive_references("Headcount") == set()
        assert graph.transitive_referenced_by("Headcount") == set()

    def test_is_reachable_from_visual(self):
        m_a = Measure(name="Base Revenue", table="Sales", expression="SUM(Sales[Amount])")
        m_b = Measure(name="Net Revenue", table="Sales", expression="[Base Revenue] * 0.9")
        m_c = Measure(name="Executive KPI", table="Sales", expression="[Net Revenue] / 100")
        m_unused = Measure(name="Legacy Measure", table="Sales", expression="100")

        dax = DaxDictionary(measures=[m_a, m_b, m_c, m_unused])
        graph = build_dax_graph(dax)

        # Visual only contains Executive KPI
        visual_refs = {"Executive KPI"}

        # Executive KPI is directly in visual
        assert graph.is_reachable_from_visual("Executive KPI", visual_refs)
        # Net Revenue and Base Revenue are transitively reachable
        assert graph.is_reachable_from_visual("Net Revenue", visual_refs)
        assert graph.is_reachable_from_visual("Base Revenue", visual_refs)
        # Legacy Measure is not reachable
        assert not graph.is_reachable_from_visual("Legacy Measure", visual_refs)

    def test_case_insensitive_matching(self):
        m_base = Measure(name="Base Revenue", table="Sales", expression="SUM(Sales[Amount])")
        # Reference in lowercase: [base revenue]
        m_ratio = Measure(name="Revenue Ratio", table="Sales", expression="[base revenue] / 10")
        dax = DaxDictionary(measures=[m_base, m_ratio])
        graph = build_dax_graph(dax)

        assert graph.references("Revenue Ratio") == {"Base Revenue"}
        assert graph.referenced_by("Base Revenue") == {"Revenue Ratio"}
        assert graph.is_reachable_from_visual("Base Revenue", {"revenue ratio"})

    def test_cycle_detection_and_safety(self):
        # A -> B -> A (circular reference)
        m_a = Measure(name="Measure A", table="Sales", expression="[Measure B] + 1")
        m_b = Measure(name="Measure B", table="Sales", expression="[Measure A] - 1")
        dax = DaxDictionary(measures=[m_a, m_b])
        graph = build_dax_graph(dax)

        cycles = graph.find_cycles()
        assert len(cycles) > 0

        # Must not hang or crash in transitive queries
        trans_a = graph.transitive_references("Measure A")
        assert "Measure B" in trans_a

        trans_b = graph.transitive_references("Measure B")
        assert "Measure A" in trans_b

        # is_reachable_from_visual must terminate cleanly
        assert graph.is_reachable_from_visual("Measure A", {"Measure B"})

    def test_calculated_column_references(self):
        cc1 = CalculatedColumn(name="GrossPrice", table="Sales", expression="Sales[UnitCost] * 1.2")
        m1 = Measure(name="Total Gross", table="Sales", expression="SUM(Sales[GrossPrice])")
        dax = DaxDictionary(measures=[m1], calculated_columns=[cc1])
        graph = build_dax_graph(dax)

        assert "GrossPrice" in graph.nodes
        assert graph.nodes["GrossPrice"].kind == "calculated_column"
        assert graph.references("Total Gross") == {"GrossPrice"}


class TestQualifiedReferences:
    """`Table[Name]` names a column (or a measure of that table), never a measure elsewhere."""

    def test_column_in_other_table_is_not_a_measure_reference(self):
        sales = Measure(name="Sales", table="Fact", expression="SUM(Fact[Amount])")
        total = Measure(name="Total", table="Fact", expression="SUM(Dim[Sales])")
        graph = build_dax_graph(DaxDictionary(measures=[sales, total]))
        assert graph.references("Total") == set()
        assert graph.referenced_by("Sales") == set()

    def test_quoted_table_column_is_not_a_measure_reference(self):
        sales = Measure(name="Sales", table="Fact", expression="SUM(Fact[Amount])")
        total = Measure(name="Total", table="Fact", expression="SUM('My Dim'[Sales])")
        graph = build_dax_graph(DaxDictionary(measures=[sales, total]))
        assert graph.references("Total") == set()

    def test_qualified_reference_to_measure_in_its_own_table_is_kept(self):
        sales = Measure(name="Sales", table="Fact", expression="SUM(Fact[Amount])")
        total = Measure(name="Total", table="Fact", expression="Fact[Sales] * 2")
        graph = build_dax_graph(DaxDictionary(measures=[sales, total]))
        assert graph.references("Total") == {"Sales"}

    def test_qualified_reference_matches_table_case_insensitively(self):
        sales = Measure(name="Sales", table="Fact", expression="SUM(Fact[Amount])")
        total = Measure(name="Total", table="Fact", expression="'fact'[Sales] * 2")
        graph = build_dax_graph(DaxDictionary(measures=[sales, total]))
        assert graph.references("Total") == {"Sales"}

    def test_unqualified_reference_is_still_a_measure_reference(self):
        sales = Measure(name="Sales", table="Fact", expression="SUM(Fact[Amount])")
        total = Measure(name="Total", table="Dim", expression="[Sales] * 2")
        graph = build_dax_graph(DaxDictionary(measures=[sales, total]))
        assert graph.references("Total") == {"Sales"}


class TestDuplicateNormalisation:
    def test_text_literals_keep_their_case(self):
        from pbiscan.rules.dax import _normalise_expression as norm
        assert norm('IF([x]="ABC",1,0)') != norm('IF([x]="abc",1,0)')

    def test_text_literals_keep_their_spacing(self):
        from pbiscan.rules.dax import _normalise_expression as norm
        assert norm('IF([x]="a  b",1,0)') != norm('IF([x]="a b",1,0)')

    def test_names_keywords_and_layout_are_still_ignored(self):
        from pbiscan.rules.dax import _normalise_expression as norm
        assert norm('if( [X]="ABC",1,0 )') == norm('IF([x]="ABC",1,0)')

    def test_quote_inside_a_name_does_not_start_a_literal(self):
        from pbiscan.rules.dax import _normalise_expression as norm
        assert norm('SUM(\'T "x"\'[A]) + "Q"') == norm('sum(\'t "x"\'[a]) + "Q"')


class TestSharedNames:
    """Objects that share a name stay separate nodes; a measure keeps its plain name."""

    def test_calculated_columns_with_the_same_name_stay_separate(self):
        dax = DaxDictionary(
            measures=[Measure("Base", "F", "1"), Measure("Other", "F", "2")],
            calculated_columns=[
                CalculatedColumn("Code", "T1", '[Base] & "a"'),
                CalculatedColumn("Code", "T2", '[Other] & "b"'),
            ],
        )
        graph = build_dax_graph(dax)
        assert graph.references("T1[Code]") == {"Base"}
        assert graph.references("T2[Code]") == {"Other"}
        assert graph.referenced_by("Base") == {"T1[Code]"}
        assert "Code" not in graph.nodes

    def test_a_calculated_column_does_not_replace_a_measure_of_the_same_name(self):
        dax = DaxDictionary(
            measures=[Measure("Margin", "Fact", "1"), Measure("Total", "Fact", "Fact[Margin] * 2")],
            calculated_columns=[CalculatedColumn("Margin", "Dim", "Dim[A] - Dim[B]")],
        )
        graph = build_dax_graph(dax)
        assert graph.nodes["Margin"].kind == "measure"
        assert graph.nodes["Dim[Margin]"].kind == "calculated_column"
        assert graph.references("Total") == {"Margin"}
        assert graph.is_reachable_from_visual("Margin", {"Total"})

    def test_a_bare_reference_links_to_every_object_with_that_name(self):
        """Over-linking only makes things look more used, which is the safe direction."""
        dax = DaxDictionary(
            measures=[Measure("Margin", "Fact", "1"), Measure("Total", "Fact", "[Margin] * 2")],
            calculated_columns=[CalculatedColumn("Margin", "Dim", "1")],
        )
        assert build_dax_graph(dax).references("Total") == {"Margin", "Dim[Margin]"}

    def test_a_qualified_reference_picks_only_the_object_in_that_table(self):
        dax = DaxDictionary(
            measures=[Measure("Total", "Fact", "Dim[Margin] * 2")],
            calculated_columns=[CalculatedColumn("Margin", "Dim", "1"), CalculatedColumn("Margin", "Other", "1")],
        )
        assert build_dax_graph(dax).references("Total") == {"Dim[Margin]"}

    def test_names_that_differ_only_in_case_count_as_shared(self):
        dax = DaxDictionary(
            measures=[Measure("Total", "Fact", "[code]")],
            calculated_columns=[CalculatedColumn("Code", "T1", "1"), CalculatedColumn("code", "T2", "1")],
        )
        graph = build_dax_graph(dax)
        assert set(graph.nodes) == {"Total", "T1[Code]", "T2[code]"}
        assert graph.references("Total") == {"T1[Code]", "T2[code]"}

    def test_cycles_through_a_shared_name_are_still_found(self):
        dax = DaxDictionary(
            measures=[Measure("Margin", "Fact", "Dim[Margin]")],
            calculated_columns=[CalculatedColumn("Margin", "Dim", "Fact[Margin]")],
        )
        assert build_dax_graph(dax).find_cycles() != []
