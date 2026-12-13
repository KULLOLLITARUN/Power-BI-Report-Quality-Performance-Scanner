import { describe, expect, it } from 'vitest';
import { parseDroppedPbip, type DroppedFile } from '../engine/clientScanner';
import { scanFilesOffThread } from './scanClient';

const files: DroppedFile[] = [
  { name: 'Sales.tmdl', path: 'p.SemanticModel/definition/tables/Sales.tmdl', content: "table Sales\n\tmeasure Total = SUM(Sales[Amount])\n\tcolumn Amount\n\t\tdataType: int64\n" },
  { name: 'Dim.tmdl', path: 'p.SemanticModel/definition/tables/Dim.tmdl', content: "table Dim\n\tcolumn Id\n\t\tdataType: int64\n" },
];

describe('scanFilesOffThread (no Worker in this environment: runs inline)', () => {
  it('returns exactly what parseDroppedPbip returns', async () => {
    expect(await scanFilesOffThread(files, 'p.pbip')).toEqual(parseDroppedPbip(files, 'p.pbip'));
  });

  it('reports progress that rises from near 0 to below 1, with a label each time', async () => {
    const seen: [number, string][] = [];
    await scanFilesOffThread(files, 'p.pbip', (f, l) => seen.push([f, l]));
    expect(seen.length).toBeGreaterThan(3);
    for (let i = 1; i < seen.length; i++) expect(seen[i][0]).toBeGreaterThanOrEqual(seen[i - 1][0]);
    expect(seen[0][0]).toBeLessThan(0.1);
    expect(seen[seen.length - 1][0]).toBeLessThan(1);
    expect(seen.every(([, l]) => l.length > 0)).toBe(true);
  });

  it('rejects when the scan throws, instead of hanging', async () => {
    await expect(scanFilesOffThread(null as unknown as DroppedFile[], 'p.pbip')).rejects.toThrow();
  });
});
