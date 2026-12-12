import { describe, expect, it } from 'vitest';
import { buildDaxGraph, serializeDaxGraph } from './daxGraph';
import { extractMeasureNamesFromExprTree } from './semanticReferences';

describe('serializeDaxGraph', () => {
  it('emits nodes, edges and reverse references shaped like the Python scan output', () => {
    const measures = [
      { name: 'Total', table: 'Sales', expression: 'SUM(Sales[Amount])' },
      { name: 'Margin', table: 'Sales', expression: '[total] * 0.2' },
    ];
    const calcCols = [{ name: 'Band', table: 'Sales', expression: 'IF([Margin] > 1, "hi", "lo")' }];
    const out = serializeDaxGraph(buildDaxGraph(measures, calcCols), measures);
    expect(out.nodes).toEqual([
      { name: 'Total', table: 'Sales', kind: 'measure', expression: 'SUM(Sales[Amount])', references: [], referenced_by: ['Margin'] },
      { name: 'Margin', table: 'Sales', kind: 'measure', expression: '[total] * 0.2', references: ['Total'], referenced_by: ['Band'] },
      { name: 'Band', table: 'Sales', kind: 'calculated_column', expression: '', references: ['Margin'], referenced_by: [] },
    ]);
    expect(out.edges).toEqual([{ source: 'Margin', target: 'Total' }, { source: 'Band', target: 'Margin' }]);
    expect(out.has_cycles).toBe(false);
    expect(out.cycles).toEqual([]);
  });

  it('reports cycles closed by their first node', () => {
    const measures = [
      { name: 'A', table: 'T', expression: '[B]' },
      { name: 'B', table: 'T', expression: '[A]' },
    ];
    const out = serializeDaxGraph(buildDaxGraph(measures, []), measures);
    expect(out.has_cycles).toBe(true);
    expect(out.cycles).toEqual([['A', 'B', 'A']]);
  });
});

describe('extractMeasureNamesFromExprTree', () => {
  it('extracts measure names from valid Measure.Property structures', () => {
    const tree = {
      objects: {
        referenceLabel: [
          {
            properties: {
              value: {
                expr: {
                  Measure: {
                    Property: 'Total Profit',
                  },
                },
              },
            },
          },
        ],
      },
    };
    const refs = extractMeasureNamesFromExprTree(tree);
    expect(Array.from(refs)).toEqual(['Total Profit']);
  });

  it('ignores non-string Property types, empty strings, and non-measure string literals', () => {
    const tree = {
      title: 'Total Profit', // Plain string literal, NOT a Measure object
      displayName: 'Total Profit',
      objects: {
        badMeasure1: { Measure: { Property: 12345 } }, // Non-string number
        badMeasure2: { Measure: { Property: { nested: 'obj' } } }, // Non-string object
        badMeasure3: { Measure: { Property: '' } }, // Empty string
        badMeasure4: { Measure: null },
        badMeasure5: { Measure: [] }, // Array Measure
        validWhitespace: { Measure: { Property: '   ' } }, // Preserved as-is (matches Python)
      },
    };
    const refs = extractMeasureNamesFromExprTree(tree);
    expect(Array.from(refs)).toEqual(['   ']);
  });
});

describe('qualified references', () => {
  const sales = { name: 'Sales', table: 'Fact', expression: 'SUM(Fact[Amount])' };

  it('does not link a measure to a same-named column of another table', () => {
    const total = { name: 'Total', table: 'Fact', expression: "SUM(Dim[Sales]) + SUM('My Dim'[Sales])" };
    const graph = buildDaxGraph([sales, total], []);
    expect([...graph.references('Total')]).toEqual([]);
    expect([...graph.referencedBy('Sales')]).toEqual([]);
  });

  it('keeps a qualified reference to a measure of its own table, ignoring case', () => {
    const total = { name: 'Total', table: 'Fact', expression: "'fact'[Sales] * 2" };
    expect([...buildDaxGraph([sales, total], []).references('Total')]).toEqual(['Sales']);
  });

  it('keeps an unqualified reference', () => {
    const total = { name: 'Total', table: 'Dim', expression: '[Sales] * 2' };
    expect([...buildDaxGraph([sales, total], []).references('Total')]).toEqual(['Sales']);
  });
});

describe('shared names', () => {
  it('keeps calculated columns with the same name as separate nodes', () => {
    const measures = [
      { name: 'Base', table: 'F', expression: '1' },
      { name: 'Other', table: 'F', expression: '2' },
    ];
    const cols = [
      { name: 'Code', table: 'T1', expression: '[Base] & "a"' },
      { name: 'Code', table: 'T2', expression: '[Other] & "b"' },
    ];
    const graph = buildDaxGraph(measures, cols);
    expect([...graph.references('T1[Code]')]).toEqual(['Base']);
    expect([...graph.references('T2[Code]')]).toEqual(['Other']);
    expect([...graph.referencedBy('Base')]).toEqual(['T1[Code]']);
    expect(graph.nodes.has('Code')).toBe(false);
  });

  it('does not let a calculated column replace a measure of the same name', () => {
    const measures = [
      { name: 'Margin', table: 'Fact', expression: '1' },
      { name: 'Total', table: 'Fact', expression: 'Fact[Margin] * 2' },
    ];
    const graph = buildDaxGraph(measures, [{ name: 'Margin', table: 'Dim', expression: 'Dim[A] - Dim[B]' }]);
    expect(graph.nodes.get('Margin')!.kind).toBe('measure');
    expect(graph.nodes.get('Dim[Margin]')!.kind).toBe('calculated_column');
    expect([...graph.references('Total')]).toEqual(['Margin']);
    expect(graph.isReachableFromVisual('Margin', new Set(['Total']))).toBe(true);
  });

  it('links a bare reference to every object with that name, and a qualified one to its table only', () => {
    const cols = [
      { name: 'Margin', table: 'Dim', expression: '1' },
      { name: 'Margin', table: 'Other', expression: '1' },
    ];
    const bare = buildDaxGraph([{ name: 'Total', table: 'Fact', expression: '[Margin]' }], cols);
    expect([...bare.references('Total')].sort()).toEqual(['Dim[Margin]', 'Other[Margin]']);
    const qualified = buildDaxGraph([{ name: 'Total', table: 'Fact', expression: 'Dim[Margin]' }], cols);
    expect([...qualified.references('Total')]).toEqual(['Dim[Margin]']);
  });

  it('exports each node once under its key, with expressions only on measures', () => {
    const measures = [
      { name: 'Margin', table: 'Fact', expression: '1' },
      { name: 'Total', table: 'Fact', expression: 'Fact[Margin] * 2' },
    ];
    const out = serializeDaxGraph(buildDaxGraph(measures, [{ name: 'Margin', table: 'Dim', expression: '2' }]), measures);
    const names = out.nodes.map((n) => n.name);
    expect(names).toEqual(['Margin', 'Total', 'Dim[Margin]']);
    expect(out.nodes.find((n) => n.name === 'Dim[Margin]')!.expression).toBe('');
    expect(out.edges).toEqual([{ source: 'Total', target: 'Margin' }]);
  });
});
