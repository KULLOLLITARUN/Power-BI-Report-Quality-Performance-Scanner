"""DAX Dependency Graph — canonical representation of references between measures and calculated columns.

Built once during CanonicalBuilder construction from DaxDictionary.
Enables multi-hop dependency analysis, transitive reachability, and cycle detection.
"""
from __future__ import annotations
from dataclasses import dataclass, field
import re
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from pbiscan.canonical.model import DaxDictionary


_BRACKET_NAME = re.compile(r"\[((?:[^\]]|\]\])+)\]")


def bracket_names(expression: str) -> list[str]:
    """Every [Name] in a DAX expression, with the `]]` escape for a literal `]` undone.

    `[Margin [%]]]` names the object `Margin [%]`. Mirrored by bracketNames in
    studio-ui/src/engine/daxGraph.ts.
    """
    return [raw.replace("]]", "]") for raw in _BRACKET_NAME.findall(expression)]


# An optional table qualifier ('Quoted Table' or Plain_Table) directly before a [Name].
_QUALIFIED_REF = re.compile(
    r"(?:'((?:[^']|'')+)'|([A-Za-z_][A-Za-z0-9_]*))?\[((?:[^\]]|\]\])+)\]"
)


def bracket_refs(expression: str) -> list[tuple[str | None, str]]:
    """Every `[Name]` with the table written in front of it, as (table or None, name).

    `Sales[Amount]` gives ("Sales", "Amount"), `'My Table'[X]` gives ("My Table", "X"), and a
    bare `[Total]` gives (None, "Total"). Escapes (`''` in a table, `]]` in a name) are undone.
    Mirrored by bracketRefs in studio-ui/src/engine/daxGraph.ts.
    """
    refs: list[tuple[str | None, str]] = []
    for quoted, plain, raw in _QUALIFIED_REF.findall(expression):
        table = quoted.replace("''", "'") if quoted else (plain or None)
        refs.append((table, raw.replace("]]", "]")))
    return refs


@dataclass
class DaxNode:
    """A single measure or calculated column as a graph node."""
    name: str
    table: str
    kind: str  # "measure" | "calculated_column"


@dataclass
class DaxDependencyGraph:
    """Directed graph of DAX object references, built once from DaxDictionary."""
    nodes: dict[str, DaxNode] = field(default_factory=dict)
    edges: dict[str, set[str]] = field(default_factory=dict)          # name -> set of names it references
    reverse_edges: dict[str, set[str]] = field(default_factory=dict)  # name -> set of names that reference it

    def references(self, name: str) -> set[str]:
        """Direct (1-hop) outgoing references from this object."""
        return set(self.edges.get(name, set()))

    def referenced_by(self, name: str) -> set[str]:
        """Direct (1-hop) incoming references to this object."""
        return set(self.reverse_edges.get(name, set()))

    def transitive_references(self, name: str) -> set[str]:
        """All objects reachable by following outgoing edges, any depth (cycle-safe)."""
        visited: set[str] = set()
        stack = list(self.edges.get(name, set()))
        while stack:
            curr = stack.pop()
            if curr not in visited:
                visited.add(curr)
                for nxt in self.edges.get(curr, set()):
                    if nxt not in visited:
                        stack.append(nxt)
        return visited

    def transitive_referenced_by(self, name: str) -> set[str]:
        """All objects that can reach this one, any depth (cycle-safe)."""
        visited: set[str] = set()
        stack = list(self.reverse_edges.get(name, set()))
        while stack:
            curr = stack.pop()
            if curr not in visited:
                visited.add(curr)
                for prev in self.reverse_edges.get(curr, set()):
                    if prev not in visited:
                        stack.append(prev)
        return visited

    def is_reachable_from_visual(self, name: str, used_in_visuals: set[str]) -> bool:
        """True if `name` is in `used_in_visuals`, or is transitively referenced by anything in `used_in_visuals`."""
        lower_used = {u.lower() for u in used_in_visuals}
        
        # 1. Direct use in a visual
        if name.lower() in lower_used:
            return True

        # 2. Transitive use: check if any object that references `name` (directly or indirectly) is used in visuals
        ancestors = self.transitive_referenced_by(name)
        for anc in ancestors:
            if anc.lower() in lower_used:
                return True

        return False

    def find_cycles(self) -> list[list[str]]:
        """Returns each detected cycle as an ordered list of node names.
        
        Empty list if acyclic.
        """
        cycles: list[list[str]] = []
        visited: set[str] = set()
        rec_stack: list[str] = []
        rec_set: set[str] = set()

        def dfs(node: str) -> None:
            visited.add(node)
            rec_stack.append(node)
            rec_set.add(node)

            for neighbor in self.edges.get(node, set()):
                if neighbor in rec_set:
                    # Cycle detected
                    idx = rec_stack.index(neighbor)
                    cycle = rec_stack[idx:] + [neighbor]
                    cycles.append(cycle)
                elif neighbor not in visited:
                    dfs(neighbor)

            rec_stack.pop()
            rec_set.remove(node)

        for node in self.nodes:
            if node not in visited:
                dfs(node)

        return cycles


def build_dax_graph(dax_dict: DaxDictionary) -> DaxDependencyGraph:
    """Build a DaxDependencyGraph from a DaxDictionary.

    A node is keyed by its name, except that a calculated column whose name is also used by another
    measure or column is keyed `Table[Name]`, so objects that share a name stay separate nodes.
    Measure names are unique across the model, so a measure always keeps its plain name.
    """
    # 1. Collect every object, then decide each key
    objects: list[tuple[str, str, str, str]] = [  # (name, table, kind, expression)
        (m.name, m.table, "measure", m.expression) for m in dax_dict.measures
    ] + [
        (cc.name, cc.table, "calculated_column", cc.expression) for cc in dax_dict.calculated_columns
    ]
    uses_of_name: dict[str, int] = {}
    for name, _table, _kind, _expr in objects:
        uses_of_name[name.lower()] = uses_of_name.get(name.lower(), 0) + 1

    nodes: dict[str, DaxNode] = {}
    edges: dict[str, set[str]] = {}
    reverse_edges: dict[str, set[str]] = {}
    keys: list[str] = []
    candidates: dict[str, list[str]] = {}   # lower-case name -> the keys of the objects with that name
    for name, table, kind, _expr in objects:
        shared = uses_of_name[name.lower()] > 1
        key = f"{table}[{name}]" if shared and kind == "calculated_column" else name
        keys.append(key)
        nodes[key] = DaxNode(name=name, table=table, kind=kind)
        edges[key] = set()
        reverse_edges[key] = set()
        if key not in candidates.setdefault(name.lower(), []):
            candidates[name.lower()].append(key)

    # 2. Extract edges via [Name] matching in expressions
    for key, (_name, _table, _kind, expression) in zip(keys, objects):
        _extract_edges_for_expr(key, expression, candidates, nodes, edges, reverse_edges)

    return DaxDependencyGraph(nodes=nodes, edges=edges, reverse_edges=reverse_edges)


def _extract_edges_for_expr(
    source_key: str,
    expression: str,
    candidates: dict[str, list[str]],
    nodes: dict[str, DaxNode],
    edges: dict[str, set[str]],
    reverse_edges: dict[str, set[str]],
) -> None:
    if not expression:
        return

    # `Table[Name]` can only mean the object called Name in that table; a column of another table that
    # shares the name is not a link. A bare `[Name]` could mean any object with that name, so it links to
    # all of them: that can only make something look more used, never less.
    for table, raw_ref in bracket_refs(expression):
        for target_key in candidates.get(raw_ref.strip().lower(), []):
            target_table = nodes[target_key].table
            if table and target_table and table.lower() != target_table.lower():
                continue
            if target_key != source_key:
                edges[source_key].add(target_key)
                reverse_edges[target_key].add(source_key)
