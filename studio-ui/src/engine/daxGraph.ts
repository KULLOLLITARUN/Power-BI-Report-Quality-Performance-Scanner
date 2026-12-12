// DAX Dependency Graph — TypeScript port of pbiscan.canonical.dax_graph.
//
// Builds a directed graph of `[Name]` bracket references between measures and
// calculated columns, and answers "is this measure transitively reachable from
// something used in a visual/semantic reference root?" — the same multi-hop,
// cycle-safe reachability check the Python engine uses for DAX_UNUSED_MEASURE,
// so a base measure that's only ever consumed by another measure (which is
// itself bound to a visual) is correctly treated as used.

export interface DaxNode {
  name: string;
  table: string;
  kind: 'measure' | 'calculated_column';
}

export class DaxDependencyGraph {
  nodes: Map<string, DaxNode> = new Map();
  edges: Map<string, Set<string>> = new Map();
  reverseEdges: Map<string, Set<string>> = new Map();

  references(name: string): Set<string> {
    return new Set(this.edges.get(name) ?? []);
  }

  referencedBy(name: string): Set<string> {
    return new Set(this.reverseEdges.get(name) ?? []);
  }

  transitiveReferencedBy(name: string): Set<string> {
    const visited = new Set<string>();
    const stack = [...(this.reverseEdges.get(name) ?? [])];
    while (stack.length) {
      const curr = stack.pop()!;
      if (!visited.has(curr)) {
        visited.add(curr);
        for (const prev of this.reverseEdges.get(curr) ?? []) {
          if (!visited.has(prev)) stack.push(prev);
        }
      }
    }
    return visited;
  }

  /** True if `name` is itself in `usedInVisuals`, or is transitively referenced
   * (directly or through any number of hops) by anything in `usedInVisuals`. */
  isReachableFromVisual(name: string, usedInVisuals: Set<string>): boolean {
    const lowerUsed = new Set(Array.from(usedInVisuals).map((u) => u.toLowerCase()));

    if (lowerUsed.has(name.toLowerCase())) return true;

    const ancestors = this.transitiveReferencedBy(name);
    for (const anc of ancestors) {
      if (lowerUsed.has(anc.toLowerCase())) return true;
    }
    return false;
  }

  /** Each cycle as an ordered list of node names, closed by repeating its first node.
   * Mirrors DaxDependencyGraph.find_cycles. */
  findCycles(): string[][] {
    const cycles: string[][] = [];
    const visited = new Set<string>();
    const stack: string[] = [];
    const onStack = new Set<string>();
    const dfs = (node: string) => {
      visited.add(node);
      stack.push(node);
      onStack.add(node);
      for (const next of this.edges.get(node) ?? []) {
        if (onStack.has(next)) cycles.push([...stack.slice(stack.indexOf(next)), next]);
        else if (!visited.has(next)) dfs(next);
      }
      stack.pop();
      onStack.delete(node);
    };
    for (const node of this.nodes.keys()) if (!visited.has(node)) dfs(node);
    return cycles;
  }
}

/** The `dax_graph` block of a scan result, shaped like ScanResult.to_dict() in pbiscan/service.py. */
export function serializeDaxGraph(graph: DaxDependencyGraph, measures: DaxObject[]) {
  const expressions = new Map(measures.map((m) => [m.name.toLowerCase(), m.expression]));
  const nodes = [...graph.nodes.values()].map((n) => ({
    name: n.name,
    table: n.table,
    kind: n.kind,
    expression: expressions.get(n.name.toLowerCase()) ?? '',
    references: [...graph.references(n.name)],
    referenced_by: [...graph.referencedBy(n.name)],
  }));
  const edges = nodes.flatMap((n) => n.references.map((target) => ({ source: n.name, target })));
  const cycles = graph.findCycles();
  return { nodes, edges, has_cycles: cycles.length > 0, cycles };
}

interface DaxObject {
  name: string;
  table: string;
  expression: string;
}

/**
 * Every [Name] in a DAX expression, with the `]]` escape for a literal `]` undone, so
 * `[Margin [%]]]` names `Margin [%]`. Mirrors pbiscan.canonical.dax_graph.bracket_names.
 */
export function bracketNames(expression: string): string[] {
  return [...expression.matchAll(/\[((?:[^\]]|\]\])+)\]/g)].map((m) => m[1].replace(/\]\]/g, ']'));
}

/**
 * Every [Name] with the table written in front of it, as { table, name } (table is null for a
 * bare [Name]). `Sales[Amount]` -> Sales, `'My Table'[X]` -> My Table. Mirrors
 * pbiscan.canonical.dax_graph.bracket_refs.
 */
export function bracketRefs(expression: string): { table: string | null; name: string }[] {
  const re = /(?:'((?:[^']|'')+)'|([A-Za-z_][A-Za-z0-9_]*))?\[((?:[^\]]|\]\])+)\]/g;
  return [...expression.matchAll(re)].map((m) => ({
    table: m[1] ? m[1].replace(/''/g, "'") : (m[2] ?? null),
    name: m[3].replace(/\]\]/g, ']'),
  }));
}

export function buildDaxGraph(measures: DaxObject[], calcColumns: DaxObject[]): DaxDependencyGraph {
  const graph = new DaxDependencyGraph();

  for (const m of measures) {
    graph.nodes.set(m.name, { name: m.name, table: m.table, kind: 'measure' });
    graph.edges.set(m.name, new Set());
    graph.reverseEdges.set(m.name, new Set());
  }
  for (const cc of calcColumns) {
    graph.nodes.set(cc.name, { name: cc.name, table: cc.table, kind: 'calculated_column' });
    graph.edges.set(cc.name, new Set());
    graph.reverseEdges.set(cc.name, new Set());
  }

  const nameLookup = new Map<string, string>();
  for (const n of graph.nodes.keys()) nameLookup.set(n.toLowerCase(), n);

  const extractEdges = (sourceName: string, expression: string) => {
    if (!expression) return;
    for (const { table, name } of bracketRefs(expression)) {
      const refClean = name.trim();
      const targetName = nameLookup.get(refClean.toLowerCase());
      // `Table[Name]` is the object called Name in that table; a same-named column elsewhere is no link.
      const targetTable = targetName ? graph.nodes.get(targetName)!.table : '';
      if (table && targetTable && table.toLowerCase() !== targetTable.toLowerCase()) continue;
      if (targetName && targetName !== sourceName) {
        graph.edges.get(sourceName)!.add(targetName);
        graph.reverseEdges.get(targetName)!.add(sourceName);
      }
    }
  };

  for (const m of measures) extractEdges(m.name, m.expression);
  for (const cc of calcColumns) extractEdges(cc.name, cc.expression);

  return graph;
}
