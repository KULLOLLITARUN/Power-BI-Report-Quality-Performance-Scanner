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
  // A node is named by its graph key: its own name, or Table[Name] for a calculated column that shares a
  // name with another object, so every node and edge endpoint is unique. Mirrors ScanResult.to_dict().
  const nodes = [...graph.nodes.entries()].map(([key, n]) => ({
    name: key,
    table: n.table,
    kind: n.kind,
    expression: n.kind === 'measure' ? (expressions.get(n.name.toLowerCase()) ?? '') : '',
    references: [...graph.references(key)],
    referenced_by: [...graph.referencedBy(key)],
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

/**
 * Mirrors pbiscan.canonical.dax_graph.build_dax_graph. A node is keyed by its name, except that a
 * calculated column whose name is also used by another measure or column is keyed `Table[Name]`, so
 * objects that share a name stay separate nodes. A measure always keeps its plain name.
 */
export function buildDaxGraph(measures: DaxObject[], calcColumns: DaxObject[]): DaxDependencyGraph {
  const graph = new DaxDependencyGraph();
  const objects = [
    ...measures.map((o) => ({ ...o, kind: 'measure' as const })),
    ...calcColumns.map((o) => ({ ...o, kind: 'calculated_column' as const })),
  ];

  const usesOfName = new Map<string, number>();
  for (const o of objects) usesOfName.set(o.name.toLowerCase(), (usesOfName.get(o.name.toLowerCase()) ?? 0) + 1);

  const keys: string[] = [];
  const candidates = new Map<string, string[]>(); // lower-case name -> keys of the objects with that name
  for (const o of objects) {
    const shared = (usesOfName.get(o.name.toLowerCase()) ?? 0) > 1;
    const key = shared && o.kind === 'calculated_column' ? `${o.table}[${o.name}]` : o.name;
    keys.push(key);
    graph.nodes.set(key, { name: o.name, table: o.table, kind: o.kind });
    graph.edges.set(key, new Set());
    graph.reverseEdges.set(key, new Set());
    const list = candidates.get(o.name.toLowerCase()) ?? [];
    if (!list.includes(key)) list.push(key);
    candidates.set(o.name.toLowerCase(), list);
  }

  // `Table[Name]` can only mean the object called Name in that table; a same-named column elsewhere is no
  // link. A bare [Name] could mean any object with that name, so it links to all of them: that can only
  // make something look more used, never less.
  objects.forEach((o, i) => {
    const sourceKey = keys[i];
    if (!o.expression) return;
    for (const { table, name } of bracketRefs(o.expression)) {
      for (const targetKey of candidates.get(name.trim().toLowerCase()) ?? []) {
        const targetTable = graph.nodes.get(targetKey)!.table;
        if (table && targetTable && table.toLowerCase() !== targetTable.toLowerCase()) continue;
        if (targetKey !== sourceKey) {
          graph.edges.get(sourceKey)!.add(targetKey);
          graph.reverseEdges.get(targetKey)!.add(sourceKey);
        }
      }
    }
  });

  return graph;
}
