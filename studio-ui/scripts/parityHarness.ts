// Parity harness: runs the browser-side clientScanner.ts against a fixture
// directory on disk and prints its findings as JSON to stdout, so a Python
// test can diff them against pbiscan.service.ScanService's output for the
// same fixture. See tests/unit/test_client_scanner_parity.py.
import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';
import type { PageInfo, ScanResult } from '../src/types';
import { parseDroppedPbip, DroppedFile, SEVERITY_DEDUCTIONS, CATEGORY_WEIGHTS, RULE_CATALOG, overallScore } from '../src/engine/clientScanner';
import { extractMeasureNamesFromExprTree } from '../src/engine/semanticReferences';

function collectFiles(root: string): DroppedFile[] {
  const out: DroppedFile[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const rel = relative(root, full).replace(/\\/g, '/');
      const st = statSync(full);
      if (st.isDirectory()) {
        walk(full);
      } else {
        out.push({ name: entry, path: rel, content: readFileSync(full, 'utf-8') });
      }
    }
  };
  walk(root);
  return out;
}

if (process.argv[2] === '--extract-measure-names') {
  const payload = JSON.parse(readFileSync(0, 'utf-8'));
  const names = Array.from(extractMeasureNamesFromExprTree(payload)).sort();
  process.stdout.write(JSON.stringify(names));
  process.exit(0);
}

if (process.argv[2] === '--scoring-constants') {
  process.stdout.write(JSON.stringify({ deductions: SEVERITY_DEDUCTIONS, weights: CATEGORY_WEIGHTS, rules: RULE_CATALOG }));
  process.exit(0);
}

// Overall score for every [model, dax, report] triple read as JSON from stdin
if (process.argv[2] === '--overall-scores') {
  const triples: [number, number, number][] = JSON.parse(readFileSync(0, 'utf-8'));
  process.stdout.write(JSON.stringify(triples.map(([m, d, r]) => overallScore(m, d, r))));
  process.exit(0);
}

// Visual layout per page, keyed by display name, in a canonical order (see test_page_layout_matches_python_engine)
function pageLayout(pages: PageInfo[]) {
  return pages
    .map((p) => [
      p.display_name, p.width ?? 1280, p.height ?? 720,
      (p.visuals || [])
        .map((v) => [v.visual_type, v.x, v.y, v.width, v.height, v.table_refs.join('|'), v.is_slicer])
        .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))),
    ])
    .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
}

// Measure usage Studio shows as unused-measure evidence, in a canonical order (see test_measure_references_match_python_engine)
function referenceSummary(result: ScanResult) {
  const measures = new Set(result.measures.map((m) => m.name.toLowerCase()));
  const refs = new Set(
    (result.semantic_references?.references ?? [])
      .filter((r) => r.target_type === 'measure' && measures.has(r.target_name.toLowerCase()))
      .map((r) => `${r.target_name.toLowerCase()}|${r.source_type}|${r.activates_root}`)
  );
  return {
    measure_references: [...refs].sort(),
    active_roots: [...new Set((result.semantic_references?.active_roots ?? []).map((n) => n.toLowerCase()))].sort(),
    dax_edges: (result.dax_graph?.edges ?? []).map((e) => `${e.source}->${e.target}`).sort(),
    has_cycles: result.dax_graph?.has_cycles ?? null,
  };
}

// Rules whose evidence text is compared across engines (see test_new_rule_evidence_matches_python_engine).
const NEW_RULES = new Set([
  'DAX_DIVISION_OPERATOR', 'DAX_DEEP_NESTED_IF', 'MODEL_ONE_TO_ONE_RELATIONSHIP', 'REPORT_EMPTY_PAGE',
  'MODEL_UNUSED_INACTIVE_RELATIONSHIP', 'DAX_SUMMARIZE_EXPRESSION_COLUMNS', 'DAX_HASONEVALUE_VALUES',
]);

const fixtureDir = process.argv[2];
if (!fixtureDir) {
  console.error('Usage: parityHarness.cjs <fixture-dir> [--verbose] | --scoring-constants | --overall-scores');
  process.exit(1);
}

const files = collectFiles(fixtureDir);
const result = parseDroppedPbip(files, 'fixture');

if (process.argv[3] === '--verbose') {
  process.stdout.write(JSON.stringify(result.findings.map((f) => ({ rule_id: f.rule_id, location: f.location })), null, 2));
} else {
  process.stdout.write(
    JSON.stringify({
      rule_ids: result.findings.map((f) => f.rule_id).sort(),
      findings: result.findings.map((f) => [f.rule_id, f.category, f.severity, f.confidence]),
      overall: result.scores.overall,
      category_scores: result.scores.category_scores,
      unused_measures: result.findings
        .filter((f) => f.rule_id === 'DAX_UNUSED_MEASURE')
        .map((f) => f.location)
        .sort(),
      missing_measures: result.findings
        .filter((f) => f.rule_id === 'REPORT_MISSING_MEASURE')
        .map((f) => [f.location, f.evidence])
        .sort(),
      new_rule_evidence: result.findings
        .filter((f) => NEW_RULES.has(f.rule_id))
        .map((f) => [f.rule_id, f.location, f.evidence])
        .sort(),
      warnings: result.warnings,
      page_layout: pageLayout(result.pages),
      ...referenceSummary(result),
    })
  );
}
