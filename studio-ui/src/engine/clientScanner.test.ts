import { describe, expect, it } from 'vitest';
import {
  activatedRelationships,
  countSummarizeExpressionColumns,
  countUnsafeDivisions,
  hasNestedCalculate,
  hasOneValueValuesColumns,
  looksLikeDateTableName,
  looksLikeDimensionName,
  maxIfDepth,
  parseDroppedPbip,
  returnsText,
  stripDaxComments,
} from './clientScanner';
import { bracketNames } from './daxGraph';

// These mirror the Python rules in pbiscan/; tests/unit/test_client_scanner_parity.py compares
// the two engines over the golden fixtures, and these pin the edge cases directly.

describe('looksLikeDimensionName', () => {
  it('matches dim words and whole dimension words', () => {
    for (const name of ['DimCustomer', 'dim_customer', 'dimcustomer', 'Dim Date', 'Customer Lookup', 'Product Reference', 'Bridge Table', 'RefData']) {
      expect(looksLikeDimensionName(name), name).toBe(true);
    }
  });
  it('does not read ref or dim inside a longer word', () => {
    for (const name of ['Refunds', 'Preferences', 'Sales', 'Orders']) {
      expect(looksLikeDimensionName(name), name).toBe(false);
    }
  });
});

describe('looksLikeDateTableName', () => {
  it('matches whole date words and auto date tables, not look-alikes', () => {
    for (const name of ['Dim Date', 'DimDate', 'dim_date', 'Calendar', 'Fiscal Calendar', 'LocalDateTable_1a', 'localdatetable_x']) {
      expect(looksLikeDateTableName(name), name).toBe(true);
    }
    for (const name of ['Sales Updates', 'Candidates', 'Timesheet', 'Sometimes', 'Datasets']) {
      expect(looksLikeDateTableName(name), name).toBe(false);
    }
  });
});

describe('DAX scanning', () => {
  it('reads ]] as an escaped bracket, so a comment marker inside a name is not a comment', () => {
    expect(bracketNames('[Margin [%]]] + [Other]')).toEqual(['Margin [%]', 'Other']);
    const expr = 'T[a]]--b] + 1';
    expect(stripDaxComments(expr)).toBe(expr);
  });
  it('tells nested CALCULATE from sequential calls', () => {
    expect(hasNestedCalculate('CALCULATE(1) + CALCULATE(2)')).toBe(false);
    expect(hasNestedCalculate('CALCULATE(CALCULATE(1))')).toBe(true);
    expect(hasNestedCalculate('CALCULATE(T[a]]--b] + CALCULATE(1))')).toBe(true);
  });
});

describe('TMDL measure bodies', () => {
  const scan = (table: string) =>
    parseDroppedPbip([{ name: 'T.tmdl', path: 'p.SemanticModel/definition/tables/T.tmdl', content: table }]);

  it('keeps a dynamic format string in the measure DAX, so the measure it names counts as used', () => {
    const result = scan(
      'table T\n\tmeasure A = 1\n\t\tformatStringDefinition = IF([B] > 0, "0.0", "0")\n\n\tmeasure B = 2\n',
    );
    const a = result.measures.find((m) => m.name === 'A')!;
    expect(a.expression).toContain('[B]');
    expect(result.measures.find((m) => m.name === 'B')).toBeDefined();
  });

  it('treats a bare isHidden as a property, not DAX', () => {
    const result = scan('table T\n\tmeasure A = 1\n\t\tisHidden\n\t\tformatString: 0\n\n\tmeasure B = 2\n');
    const a = result.measures.find((m) => m.name === 'A')!;
    expect(a.expression).toBe('1');
    expect(a.hidden).toBe(true);
    expect(result.measures.find((m) => m.name === 'B')!.hidden).toBe(false);
  });

  it('keeps a date variation block out of the DAX', () => {
    const result = scan(
      'table T\n\tmeasure A = 1 + 1\n\t\tvariation V\n\t\t\tisDefault\n\t\t\trelationship: abc\n\t\t\tdefaultHierarchy: L.\'Date Hierarchy\'\n',
    );
    expect(result.measures.find((m) => m.name === 'A')!.expression).toBe('1 + 1');
  });
});

describe('a folder that holds several reports and models', () => {
  const tmdl = (cols: string[]) => `table Sales\n\n${cols.map((c) => `\tcolumn ${c}\n\t\tdataType: string\n`).join('\n')}`;
  const visual = (fields: string[]) => JSON.stringify({
    name: 'v1',
    visual: { visualType: 'tableEx', query: { queryState: { Values: { projections: fields.map((f) => ({
      field: { Column: { Expression: { SourceRef: { Entity: 'Sales' } }, Property: f } }, queryRef: `Sales.${f}`,
    })) } } } },
  });
  const project = (prefix: string, link: boolean) => {
    const f = (path: string, content: string) => ({ name: path.split('/').pop()!, path: `${prefix}${path}`, content });
    return [
      f('fixture.pbip', JSON.stringify({ artifacts: [{ report: { path: 'B.Report' } }] })),
      f('A.SemanticModel/definition/tables/Sales.tmdl', tmdl(['Amount'])),
      f('B.SemanticModel/definition/tables/Sales.tmdl', tmdl(['Amount', 'Region'])),
      f('A.Report/definition.pbir', JSON.stringify({ datasetReference: { byPath: { path: '../A.SemanticModel' } } })),
      f('B.Report/definition.pbir', JSON.stringify({ datasetReference: { byPath: { path: link ? '../B.SemanticModel' : '../Nope.SemanticModel' } } })),
      f('A.Report/definition/pages/Main/page.json', JSON.stringify({ name: 'Main', displayName: 'A page' })),
      f('B.Report/definition/pages/Main/page.json', JSON.stringify({ name: 'Main', displayName: 'B page' })),
      f('A.Report/definition/pages/Main/visuals/v1/visual.json', visual(['Amount', 'OnlyReportA'])),
      f('B.Report/definition/pages/Main/visuals/v1/visual.json', visual(['Amount', 'Region', 'Gone'])),
    ];
  };
  const missingColumns = (files: ReturnType<typeof project>) =>
    parseDroppedPbip(files, 'x').findings.filter((x) => x.rule_id === 'REPORT_MISSING_COLUMN').map((x) => x.location);

  it('follows the .pbip link to its report and model', () => {
    expect(missingColumns(project('', true))).toEqual(['Column: Sales[Gone]']);
  });

  it('does the same when the browser prefixes every path with the dropped folder name', () => {
    expect(missingColumns(project('MyFolder/', true))).toEqual(['Column: Sales[Gone]']);
  });

  it('reads only the chosen report: its page is the only one', () => {
    const pages = parseDroppedPbip(project('', true), 'x').pages.map((p) => p.display_name);
    expect(pages).toEqual(['B page']);
  });

  it('falls back to the first model in name order when the model link is broken', () => {
    // report B is still chosen by the .pbip; the model falls back to A, which has no Region
    expect(missingColumns(project('', false)).sort()).toEqual(['Column: Sales[Gone]', 'Column: Sales[Region]']);
  });
});

describe('returnsText', () => {
  it.each([
    ['"Total"', true],
    ['"Total: " & [Sales]', true],
    ['[A] & [B]', true],
    ['FORMAT([Sales], "0")', true],
    ['CONCATENATEX(T, T[Name], ", ")', true],
    ['VAR x = [Sales] RETURN x & " units"', true],
    ['IF([A] > 1, FORMAT([A], "0") & "B", "n/a")', true],
    ['SWITCH(TRUE(), [A] > 1, FORMAT([A], "0"), "n/a")', true],
    ['IF([A] > 1, [A], 0)', false],
    ['VAR s = "a & b" RETURN [Sales]', false],
    ['SUM(T[A])', false],
    ['[A] && [B]', false],
    ['IF([A] > 1 && [B] > 1, 1, 0)', false],
    ['DIVIDE(SUM(T[A]) & 1, 2)', false],
    ['SUM(T[A]) // "text"', false],
    ['', false],
  ])('%s -> %s', (expr, expected) => {
    expect(returnsText(expr)).toBe(expected);
  });
});

describe('TMDL measure format strings', () => {
  const scan = (table: string) =>
    parseDroppedPbip([{ name: 'T.tmdl', path: 'p.SemanticModel/definition/tables/T.tmdl', content: table }]);

  it('reads formatString and notes a dynamic format string without removing it from the DAX', () => {
    const result = scan(
      'table T\n\tmeasure A = 1\n\t\tformatString: #,0\n\n\tmeasure B = 2\n\t\tformatStringDefinition = "0.0"\n\n\tmeasure C = 3\n',
    );
    const [a, b, c] = ['A', 'B', 'C'].map((n) => result.measures.find((m) => m.name === n)!);
    expect(a.format_string).toBe('#,0');
    expect(b.dynamic_format).toBe(true);
    expect(b.expression).toContain('formatStringDefinition');
    expect(c.format_string).toBe('');
    expect(c.dynamic_format).toBe(false);
  });
});

// The same cases are checked in tests/unit/test_new_rules.py, so the two engines cannot drift.
describe('D007 countUnsafeDivisions', () => {
  const cases: [string, number][] = [
    ['[A] / [B]', 1],
    ['[A]/[B]', 1],
    ['[A] /\n [B]', 1],
    ['([A] - [B]) / (1 + [C])', 1],
    ['[A] / [B] + [C] / [D]', 2],
    ['[A] / COUNTROWS(Sales)', 1],
    ['[A] / 100', 0],
    ['[A] / 2.5 * 3', 0],
    ['[A] / .5', 0],
    ['[A] / 1e6', 0],
    ['[A] / 2.5E-3', 0],
    ['[A] / 1e6x', 1],
    ['DIVIDE([A], [B])', 0],
    ['[A] // / [B]', 0],
    ['[A] -- / [B]', 0],
    ['/* / [B] */ [A]', 0],
    ['"a/b" & [A]', 0],
    ['[a/b] + [A]', 0],
    ["'Dim/Date'[Year] + 1", 0],
  ];
  it.each(cases)('%j has %i unsafe division(s)', (expr, n) => {
    expect(countUnsafeDivisions(expr)).toBe(n);
  });
});

describe('D008 maxIfDepth', () => {
  const cases: [string, number][] = [
    ['IF(a, 1, 2)', 1],
    ['IF(a, 1, 2) + IF(b, 1, 2)', 1],
    ['IF(a, 1, IF(b, 2, 3))', 2],
    ['IF(a, 1, IF(b, 2, IF(c, 3, IF(d, 4, 5))))', 4],
    ['IF(a, IF(b, IF(c, IF(d, 1, 2), 3), 4), 5)', 4],
    ['IF(a, IF(b, 1, 2), IF(c, 3, IF(d, 4, 5)))', 3],
    ['IFERROR(IF(a, 1, IF(b, 2, 3)), 0)', 2],
    ['IF(MAX(IF(x, 1, 2), IF(y, IF(z, 1, 2), 3)), 1, 0)', 3],
    ['SWITCH(TRUE(), a, 1, b, 2, 3)', 0],
    ['"IF(IF(IF(IF(" & IF(a, 1, 2)', 1],
    ['IF(a, 1, 2) // IF(IF(IF(IF(', 1],
    ['[IF(IF(IF(IF(] + 1', 0],
    ['MODIFY(a)', 0],
  ];
  it.each(cases)('%j nests IF %i deep', (expr, n) => {
    expect(maxIfDepth(expr)).toBe(n);
  });
});

describe('D009 countSummarizeExpressionColumns', () => {
  const cases: [string, number][] = [
    ['SUMMARIZE(Sales, Sales[Region], "Total", SUM(Sales[Amt]))', 1],
    ['SUMMARIZE(Sales, Sales[R], "A", 1, "B", FORMAT(1, "0"))', 2],
    ['SUMMARIZE(Sales, Sales[Region])', 0],
    ['ADDCOLUMNS(SUMMARIZE(Sales, Sales[Region]), "T", 1)', 0],
    ['SUMMARIZE(Sales, ROLLUP(Sales[Region]), "T", SUM(Sales[A]), "S", ISSUBTOTAL(Sales[Region]))', 0],
    ['SUMMARIZECOLUMNS(Sales[Region], "T", 1)', 0],
    ['SUMX(SUMMARIZE(Sales, Sales[R], "A", 1), [A])', 1],
    ['SUMMARIZE(SUMMARIZE(Sales, Sales[R], "A", 1), Sales[R], "B", 2)', 2],
    ['"SUMMARIZE(x, ""a"", 1)" & 1', 0],
    ['// SUMMARIZE(a, "b", 1)\n1', 0],
  ];
  it.each(cases)('%j adds %i column(s)', (expr, n) => {
    expect(countSummarizeExpressionColumns(expr)).toBe(n);
  });
});

describe('D010 hasOneValueValuesColumns', () => {
  const cases: [string, string[]][] = [
    ['IF(HASONEVALUE(Product[Name]), VALUES(Product[Name]), "x")', ['Product[Name]']],
    ['IF(HASONEVALUE( Product[Name] ), VALUES(Product [Name] ), 1)', ['Product[Name]']],
    ['IF(HASONEVALUE(Product[Name]), VALUES(Product[Code]), 1)', []],
    ['IF(HASONEVALUE(P[a]), DISTINCT(P[a]), IF(HASONEVALUE(P[b]), VALUES(P[b]), 0))', ['P[a]', 'P[b]']],
    ['IF(HASONEVALUE(P[a]), VALUES(P[a]), HASONEVALUE(P[a]) + VALUES(P[a]))', ['P[a]']],
    ['SELECTEDVALUE(P[a])', []],
    ['HASONEVALUE(P[a]) // VALUES(P[a])', []],
    ['"HASONEVALUE(P[a]) VALUES(P[a])"', []],
  ];
  it.each(cases)('%j reads %j', (expr, cols) => {
    expect(hasOneValueValuesColumns(expr)).toEqual(cols);
  });
});

describe('M010 activatedRelationships', () => {
  const show = (s: Set<string> | null) =>
    s ? [...s].map((k) => k.split('\u0001').map((x) => x.replace('\u0000', '|')).join(' <> ')).sort() : null;

  it('reads plain and quoted references in either order', () => {
    const text = "USERELATIONSHIP(Sales[Date], 'Calendar'[Date]) USERELATIONSHIP('Ship Date'[Key], Orders[ShipKey])";
    expect(show(activatedRelationships([text]))).toEqual(['calendar|date <> sales|date', 'orders|shipkey <> ship date|key']);
  });
  it('allows line breaks, extra spaces and any case', () => {
    expect(show(activatedRelationships(['USERELATIONSHIP(\n   Sales[Date],\n  Calendar[Date])']))).toEqual(['calendar|date <> sales|date']);
    expect(show(activatedRelationships(['userelationship(SALES[DATE], calendar[date])']))).toEqual(['calendar|date <> sales|date']);
  });
  it('treats no calls as nothing activated', () => {
    expect(show(activatedRelationships(['CALCULATE([x])', '']))).toEqual([]);
  });
  it.each([
    ['a variable', 'USERELATIONSHIP(Sales[Date], DateVar)'],
    ['one argument', 'USERELATIONSHIP(Sales[Date])'],
    ['a call split across JSON array entries', '"USERELATIONSHIP(",\n"  Sales[Date],"'],
    ['one readable and one unreadable call', 'USERELATIONSHIP(Sales[Date], Calendar[Date]) USERELATIONSHIP(x, y)'],
  ])('gives up instead of guessing on %s', (_label, text) => {
    expect(activatedRelationships([text])).toBeNull();
  });
});
