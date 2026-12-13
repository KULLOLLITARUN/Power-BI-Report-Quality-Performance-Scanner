import { ScanResult, AuditFinding, TableInfo, RelationshipInfo, MeasureInfo, CalculatedColumnInfo, PageInfo, ScoreData, VisualInfo } from '../types';
import {
  SemanticReferenceIndex,
  SemanticReference,
  ReferenceSourceType,
  CalcItem,
  extractCalcGroupReferences,
  extractFieldParamReferences,
  extractRlsTmdlReferences,
  extractRlsBimReferences,
  extractMeasureNamesFromExprTree,
  extractColumnRefs,
  ColumnRef,
} from './semanticReferences';
import { bracketNames, buildDaxGraph, serializeDaxGraph } from './daxGraph';
import { SUPPRESSIONS_FILENAME, applySuppressions, loadSuppressions } from './suppressions';

export interface DroppedFile {
  name: string;
  path: string;
  content: string;
}

/** The (table, column) pairs each visual and each page's filter pane use. Kept beside the scan, not in
 * VisualInfo / PageInfo, so the scan output is unchanged. Read only by REPORT_MISSING_COLUMN. */
interface ColumnRefIndex {
  visuals: Map<VisualInfo, ColumnRef[]>;
  pages: Map<PageInfo, ColumnRef[]>;
}

/** Records a report-side measure reference (page filter, report filter, bookmark, report-level measure). */
type ReportRefSink = (target: string, sourceType: ReferenceSourceType, sourceObject: string) => void;

interface CalcGroupEntry {
  table: string;
  items: CalcItem[];
}

/** DAX/M text that can name a measure without being a measure's main expression: a table's
 * partition source, or a format-string, KPI or detail-rows expression carried by a model.bim
 * measure. Mirrors CanonicalBuilder._model_expression_references. */
interface ModelExprSource {
  table: string;
  text: string;
  /** Set for measure properties; a measure's own property text never counts as a use of itself. */
  owner?: string;
}

const NAMEOF_CALL = /\bNAMEOF\s*\(\s*(?:'[^']*'|[A-Za-z_]\w*)?\s*\[(?:[^\]]|\]\])+\]\s*\)/gi;

/** Measure keys that never hold DAX, so number formats like `[Red]` are not read as references. */
const NON_EXPRESSION_MEASURE_KEYS = new Set([
  'name', 'expression', '_table', 'formatString', 'description', 'displayFolder', 'lineageTag',
  'annotations', 'extendedProperties', 'dataType', 'summarizeBy', 'dataCategory', 'isHidden',
]);

function stringsIn(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  if (value && typeof value === 'object') return Object.values(value as Record<string, unknown>).flatMap(stringsIn);
  return [];
}

/**
 * Mirrors pbiscan.rules.dax._walk_dax: one pass aware of strings, names and comments.
 * `blank` replaces literal contents with spaces: 'none', 'strings' ("text" only),
 * or 'all' (also 'Table Names' and [Column Names]).
 */
function walkDax(expr: string, dropComments: boolean, blank: 'none' | 'strings' | 'all'): string {
  let out = '';
  let i = 0;
  const n = expr.length;
  while (i < n) {
    const ch = expr[i];
    if (ch === '"' || ch === "'" || ch === '[') {
      const close = ch === '[' ? ']' : ch;
      const doBlank = blank === 'all' || (blank === 'strings' && ch === '"');
      out += ch;
      i++;
      while (i < n) {
        const c = expr[i];
        if (c === close) {
          // A doubled delimiter ("", '' or ]]) is an escaped character, not the end.
          if (expr[i + 1] === close) {
            out += doBlank ? '  ' : c + c;
            i += 2;
            continue;
          }
          out += c;
          i++;
          break;
        }
        out += doBlank && c !== '\n' ? ' ' : c;
        i++;
      }
    } else if (dropComments && (expr.startsWith('//', i) || expr.startsWith('--', i))) {
      while (i < n && expr[i] !== '\n') i++;
      out += ' ';
    } else if (dropComments && expr.startsWith('/*', i)) {
      const end = expr.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      out += ' ';
    } else {
      out += ch;
      i++;
    }
  }
  return out;
}

/** Mirrors pbiscan.rules.dax.strip_dax_comments. */
export function stripDaxComments(expr: string): string {
  return walkDax(expr, true, 'none');
}

/** Mirrors pbiscan.rules.dax.dax_code_only: comments removed, "text" literals blanked. */
export function daxCodeOnly(expr: string): string {
  return walkDax(expr, true, 'strings');
}

/** Mirrors pbiscan.rules.dax.has_nested_calculate: CALCULATE( inside another CALCULATE's arguments. */
export function hasNestedCalculate(expr: string): boolean {
  const code = walkDax(expr, true, 'all');
  const opens: number[] = [];
  const re = /\bCALCULATE\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code)) !== null) opens.push(m.index + m[0].length);
  for (let idx = 0; idx < opens.length; idx++) {
    const start = opens[idx];
    let depth = 1;
    let pos = start;
    while (pos < code.length && depth) {
      if (code[pos] === '(') depth++;
      else if (code[pos] === ')') depth--;
      pos++;
    }
    const end = depth === 0 ? pos : code.length;
    for (let j = idx + 1; j < opens.length; j++) {
      if (opens[j] >= start && opens[j] < end) return true;
    }
  }
  return false;
}

const MAX_NAMED_MEASURES = 10;
const TEXT_FUNCTION_START = /^(?:FORMAT|CONCATENATEX|CONCATENATE|UNICHAR)\s*\(/i;
const BRANCHING_START = /^(?:IF|SWITCH)\s*\(/i;
const FORMAT_CALL = /\bFORMAT\s*\(/i;

/** Parenthesis depth in front of each character of `code`. */
function depthsOf(code: string): number[] {
  const depths: number[] = [];
  let depth = 0;
  for (const ch of code) {
    if (ch === ')') depth = Math.max(0, depth - 1);
    depths.push(depth);
    if (ch === '(') depth++;
  }
  return depths;
}

/** Mirrors pbiscan.rules.dax.returns_text: true when a measure's final result is clearly text. */
export function returnsText(expr: string): boolean {
  const code = walkDax(expr, true, 'all');
  const depths = depthsOf(code);
  let tailStart = 0;
  for (const m of code.matchAll(/\bRETURN\b/gi)) {
    if (depths[m.index!] === 0) tailStart = m.index! + m[0].length;
  }
  const tail = code.slice(tailStart).trim();
  if (!tail) return false;
  if (tail.startsWith('"') || TEXT_FUNCTION_START.test(tail)) return true;
  if (BRANCHING_START.test(tail) && FORMAT_CALL.test(tail)) return true;
  const tailDepths = depthsOf(tail);
  for (let i = 0; i < tail.length; i++) {
    if (tailDepths[i] === 0 && tail[i] === '&' && tail[i - 1] !== '&' && tail[i + 1] !== '&') return true;
  }
  return false;
}

const DATE_NAME_WORDS = new Set([
  'date', 'dates', 'calendar', 'calendars', 'time', 'dimdate', 'dimcalendar', 'dimtime',
]);

/** Mirrors pbiscan.canonical.model.looks_like_date_table_name: whole-word match, not substring. */
export function looksLikeDateTableName(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower.startsWith('localdatetable') || lower.startsWith('datetabletemplate')) return true;
  return nameWords(name).some((w) => DATE_NAME_WORDS.has(w));
}

/** Mirrors pbiscan.canonical.model.name_words: lower-case words, splitting camelCase, snake_case, spaces, digits. */
export function nameWords(name: string): string[] {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z]+|[0-9]+/g) ?? [];
}

const DIMENSION_WORDS = new Set([
  'dimension', 'dimensions', 'lookup', 'lookups', 'ref', 'refs', 'reference', 'references', 'bridge', 'bridges',
]);

/** Mirrors pbiscan.canonical.model.looks_like_dimension_name: a `dim...` word or a whole dimension word. */
export function looksLikeDimensionName(name: string): boolean {
  return nameWords(name).some((w) => w.startsWith('dim') || DIMENSION_WORDS.has(w));
}

const QUOTED_TOKEN = /'(?:[^']|'')*'|\[(?:[^\]]|\]\])*\]|"(?:[^"]|"")*"/g;

/** Mirrors pbiscan.rules.dax._normalise_expression: "text" literals keep their case and spacing. */
export function normalizeDaxExpression(expr: string): string {
  const literals: string[] = [];
  const parked = stripDaxComments(expr).replace(QUOTED_TOKEN, (token) => {
    if (!token.startsWith('"')) return token;
    literals.push(token);
    return `\u0000${literals.length - 1}\u0000`;
  });
  return parked
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\(\s+/g, '(')
    .replace(/\s+\)/g, ')')
    .replace(/\[\s+/g, '[')
    .replace(/\s+\]/g, ']')
    .toLowerCase()
    .replace(/\u0000(\d+)\u0000/g, (_m, i) => literals[Number(i)]);
}

/** Files of the one project a dropped folder means, the way Power BI finds it. Mirrors
 * pbiscan.extraction.pbip_reader.resolve_project_dirs: the .pbip file names its report
 * (`artifacts[0].report.path`), and that report's definition.pbir names its model
 * (`datasetReference.byPath.path`). A link that is missing or leaves the project folder is not
 * followed; whatever is unresolved falls back to the first matching folder in name order. Files
 * inside the other reports and models are dropped, so a folder holding several projects is not merged,
 * and so are model and report files that sit outside the chosen folders (for example a loose copy of
 * a model next to the real one). A model folder with a model.bim is read from that file alone, as the
 * Python reader does, so its TMDL files are dropped (reading both counted every measure twice). With no
 * .Report or .SemanticModel folder at all there is nothing to choose between, and the files are
 * returned unchanged. */
function selectProjectFiles(files: DroppedFile[]): DroppedFile[] {
  const norm = (p: string) => p.replace(/\\/g, '/');
  const paths = files.map((f) => norm(f.path));
  const depth = (d: string) => d.split('/').length;
  const order = (a: string, b: string) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0);
  const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
  const isDir = (d: string) => paths.some((p) => p.startsWith(`${d}/`));
  const within = (d: string, base: string) => base === '' || d === base || d.startsWith(`${base}/`);
  const join = (base: string, rel: string): string | null => {
    const out = base ? base.split('/') : [];
    for (const seg of norm(rel).split('/')) {
      if (seg === '' || seg === '.') continue;
      if (seg === '..') { if (!out.length) return null; out.pop(); } else out.push(seg);
    }
    return out.join('/');
  };
  const tryParse = (text: string): any => { try { return JSON.parse(text); } catch { return null; } };
  const dirsEndingWith = (suffix: string): string[] => {
    const found = new Set<string>();
    for (const p of paths) {
      const segs = p.split('/');
      for (let i = 0; i < segs.length - 1; i++) {
        if (segs[i].endsWith(suffix)) { found.add(segs.slice(0, i + 1).join('/')); break; }
      }
    }
    return [...found].sort(order);
  };

  const reports = dirsEndingWith('.Report');
  const models = dirsEndingWith('.SemanticModel');
  let report: string | null = null;
  let model: string | null = null;
  const pbip = files.filter((f) => /\.pbip$/i.test(f.name)).sort((a, b) => order(norm(a.path), norm(b.path)))[0];
  if (pbip) {
    const base = dirOf(norm(pbip.path));
    const reportPath = tryParse(pbip.content)?.artifacts?.[0]?.report?.path;
    if (typeof reportPath === 'string') {
      const candidate = join(base, reportPath);
      if (candidate !== null && within(candidate, base) && isDir(candidate)) report = candidate;
    }
    if (report !== null) {
      const pbir = files.find((f) => norm(f.path) === `${report}/definition.pbir`);
      const modelPath = pbir ? tryParse(pbir.content)?.datasetReference?.byPath?.path : undefined;
      if (typeof modelPath === 'string') {
        const candidate = join(report, modelPath);
        if (candidate !== null && within(candidate, base) && isDir(candidate)) model = candidate;
      }
    }
  }
  report = report ?? reports[0] ?? null;
  model = model ?? models[0] ?? null;
  if (report === null && model === null) return files;
  const others = [...reports, ...models].filter((d) => d !== report && d !== model);
  const bimWins = model !== null && paths.includes(`${model}/model.bim`);
  const isModelFile = (name: string) => /\.tmdl$/i.test(name) || /^(model\.bim|database\.json)$/i.test(name);
  const isReportFile = (name: string, path: string) =>
    /^(page|pages|visual|report|reportExtensions)\.json$/i.test(name) || (path.includes('/bookmarks/') && /\.json$/i.test(name));
  return files.filter((f) => {
    const p = norm(f.path);
    if (others.some((d) => p.startsWith(`${d}/`))) return false;
    if (model !== null && isModelFile(f.name) && !p.startsWith(`${model}/`)) return false;
    if (bimWins && /\.tmdl$/i.test(f.name)) return false;
    if (report !== null && isReportFile(f.name, p) && !p.startsWith(`${report}/`)) return false;
    return true;
  });
}

// D007 helpers (mirror pbiscan.rules.dax.count_unsafe_divisions): a `/` whose divisor is a plain
// number is fine; any other divisor can be zero or blank. Comments, text literals and names are blanked first.
const FIXED_NUMBER_DIVISOR = /^\s*(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?(?![\w[(.'"])/;
export function countUnsafeDivisions(expr: string): number {
  const code = walkDax(expr, true, 'all');
  let count = 0;
  for (let i = code.indexOf('/'); i !== -1; i = code.indexOf('/', i + 1)) {
    if (!FIXED_NUMBER_DIVISOR.test(code.slice(i + 1))) count++;
  }
  return count;
}

// D008 helper (mirrors pbiscan.rules.dax.max_if_depth): deepest nesting of IF() calls.
const MAX_IF_DEPTH = 4;
export function maxIfDepth(expr: string): number {
  const code = walkDax(expr, true, 'all');
  const stack: boolean[] = []; // one entry per open parenthesis; true when it opened an IF(
  let depth = 0, best = 0;
  for (const m of code.matchAll(/\bIF\s*\(|\(|\)/gi)) {
    if (m[0] === ')') {
      if (stack.length && stack.pop()) depth--;
    } else {
      const isIf = m[0] !== '(';
      stack.push(isIf);
      if (isIf) { depth++; best = Math.max(best, depth); }
    }
  }
  return best;
}

// D009 helper (mirrors pbiscan.rules.dax.count_summarize_expression_columns): "name", expression
// pairs that SUMMARIZE() adds, skipping calls that use subtotal functions.
const SUBTOTAL_FUNCTIONS = /\b(?:ISSUBTOTAL|ROLLUP|ROLLUPGROUP|ROLLUPADDISSUBTOTAL)\b/i;
export function countSummarizeExpressionColumns(expr: string): number {
  const code = walkDax(expr, true, 'all');
  let total = 0;
  for (const match of code.matchAll(/\bSUMMARIZE\s*\(/gi)) {
    let i = match.index! + match[0].length;
    const open = i;
    let start = i;
    let depth = 1;
    const args: string[] = [];
    for (; i < code.length; i++) {
      const ch = code[i];
      if (ch === '(') depth++;
      else if (ch === ')') { depth--; if (depth === 0) break; }
      else if (ch === ',' && depth === 1) { args.push(code.slice(start, i)); start = i + 1; }
    }
    args.push(code.slice(start, i));
    if (SUBTOTAL_FUNCTIONS.test(code.slice(open, i))) continue;
    total += args.slice(1).filter((a) => a.trim().startsWith('"')).length;
  }
  return total;
}

// D010 helper (mirrors pbiscan.rules.dax.hasonevalue_values_columns): columns tested with HASONEVALUE
// and then read with VALUES or DISTINCT, in order of appearance, each once.
export function hasOneValueValuesColumns(expr: string): string[] {
  const code = walkDax(expr, true, 'strings');
  const key = (ref: string) => ref.replace(/\s+/g, '').toLowerCase();
  const read = new Set([...code.matchAll(/\b(?:VALUES|DISTINCT)\s*\(\s*([^()]+?)\s*\)/gi)].map((m) => key(m[1])));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of code.matchAll(/\bHASONEVALUE\s*\(\s*([^()]+?)\s*\)/gi)) {
    const ref = m[1].replace(/\s+/g, ' ').trim();
    const k = key(ref);
    if (read.has(k) && !seen.has(k)) { seen.add(k); out.push(ref); }
  }
  return out;
}

// M010 helpers (mirror pbiscan.rules.model.activated_relationships): the column pairs that some
// USERELATIONSHIP() call names, or null when a call cannot be read as two plain Table[Column] references.
const COLUMN_REF = String.raw`(?:'(?:[^']|'')+'|[A-Za-z_][\p{L}\p{N}_ ]*?)\[(?:[^\]]|\]\])+\]`;
const USERELATIONSHIP_ARGS = new RegExp(String.raw`\bUSERELATIONSHIP\s*\(\s*(${COLUMN_REF})\s*,\s*(${COLUMN_REF})\s*\)`, 'giu');
const REF_PARTS = /^\s*(?:'((?:[^']|'')+)'|([^[]+?))\s*\[((?:[^\]]|\]\])+)\]\s*$/;
function columnRefKey(ref: string): string | null {
  const parts = REF_PARTS.exec(ref);
  if (!parts) return null;
  const table = (parts[1] ?? parts[2]).replace(/''/g, "'").trim().toLowerCase();
  return `${table}\u0000${parts[3].replace(/\]\]/g, ']').trim().toLowerCase()}`;
}
const pairKey = (a: string, b: string) => [a, b].sort().join('\u0001');
export function activatedRelationships(texts: string[]): Set<string> | null {
  const found = new Set<string>();
  for (const text of texts) {
    const calls = (text.match(/\bUSERELATIONSHIP\s*\(/gi) || []).length;
    if (!calls) continue;
    let parsed = 0;
    for (const m of text.matchAll(USERELATIONSHIP_ARGS)) {
      const a = columnRefKey(m[1]), b = columnRefKey(m[2]);
      if (a === null || b === null) return null;
      found.add(pairKey(a, b));
      parsed++;
    }
    if (parsed !== calls) return null;
  }
  return found;
}

/** Called as the scan advances: `fraction` runs 0..1, `label` names the current stage. Reporting only. */
export type ScanProgress = (fraction: number, label: string) => void;

export function parseDroppedPbip(files: DroppedFile[], projectName: string = "uploaded_report.pbip", onProgress?: ScanProgress): ScanResult {
  onProgress?.(0.02, 'Reading project files');
  const tables: TableInfo[] = [];
  const relationships: RelationshipInfo[] = [];
  const measures: MeasureInfo[] = [];
  const calcCols: CalculatedColumnInfo[] = [];
  const pages: PageInfo[] = [];
  const mSources: { table: string; source: string }[] = [];
  const modelExprSources: ModelExprSource[] = [];
  const calcGroupEntries: CalcGroupEntry[] = [];
  const roleReferences: ReturnType<typeof extractRlsTmdlReferences> = [];

  // Filter out backup folders, git, and metadata. A leading byte-order mark is
  // dropped: it would hide a TMDL file's first line and make JSON.parse fail.
  const readableFiles = files.filter(f => {
    const p = f.path.toLowerCase().replace(/\\/g, '/');
    return !p.includes('/backup/') && !p.startsWith('backup/') && !p.includes('/.git/') && !p.includes('/.pbi/');
  }).map((f) => (f.content.charCodeAt(0) === 0xfeff ? { ...f, content: f.content.slice(1) } : f));
  // A folder holding several reports or models means one project: the one the .pbip file links to.
  const validFiles = selectProjectFiles(readableFiles);
  // Every file that can hold DAX, for rules that search it as a whole (mirrors
  // PBIPReader._collect_dax_search_text): .tmdl files, model.bim, report.json, reportExtensions.json.
  const daxSearchTexts = validFiles
    .filter((f) => /\.tmdl$/i.test(f.name) || /^(model\.bim|report\.json|reportExtensions\.json)$/i.test(f.name))
    .map((f) => f.content);

  // Files that exist but could not be parsed. Any of them could define or use a
  // measure, so D004 (unused measures) is not reported while this is non-empty —
  // mirrors RawExtraction.unread_files in the Python reader.
  const unreadFiles: string[] = [];

  // Check for model.bim or database.json
  const bimFile = validFiles.find(f => f.name.toLowerCase() === 'model.bim' || f.name.toLowerCase() === 'database.json');
  let bimRoles: any[] = [];
  if (bimFile) {
    const roles = parseModelBim(bimFile.content, tables, relationships, measures, calcCols, mSources, calcGroupEntries, modelExprSources);
    if (roles === null) unreadFiles.push(bimFile.path);
    else bimRoles = roles;
  }

  const reportJsonFiles: DroppedFile[] = [];
  const pageJsonFiles: DroppedFile[] = [];
  const visualJsonFiles: DroppedFile[] = [];
  const reportLevelFiles: DroppedFile[] = [];

  // 1. Process TMDL files
  onProgress?.(0.08, 'Reading the model');
  let fileNo = 0;
  for (const file of validFiles) {
    onProgress?.(0.08 + 0.52 * (fileNo++ / Math.max(1, validFiles.length)), 'Reading the model');
    const lowerPath = file.path.toLowerCase().replace(/\\/g, '/');

    // RLS role TMDL (definition/roles/*.tmdl) — must be checked before the
    // generic table-TMDL branch below, since role files don't start with `table `.
    if (lowerPath.endsWith('.tmdl') && lowerPath.includes('/roles/')) {
      const roleName = file.name.replace(/\.tmdl$/i, '');
      roleReferences.push(...extractRlsTmdlReferences(roleName, file.content, file.path));
      continue;
    }

    // Table TMDL
    // An empty table file (e.g. one emptied by `pbiscan fix`) defines and uses nothing.
    if (lowerPath.endsWith('.tmdl') && lowerPath.includes('/tables/') && file.content.trim()) {
      if (!parseTableTmdl(file.content, tables, measures, calcCols, mSources, calcGroupEntries, modelExprSources)) {
        unreadFiles.push(file.path);
      }
    }

    // Relationships TMDL
    if (lowerPath.endsWith('relationships.tmdl')) {
      parseRelationshipsTmdl(file.content, relationships);
    }

    // Modern PBIR: page.json / visual.json are collected and grouped after this
    // loop (a visual.json's page isn't known until all files have been seen).
    // Legacy report.json is self-contained (sections + visualContainers) and
    // collected too, processed in the same post-pass.
    if (lowerPath.endsWith('page.json')) {
      pageJsonFiles.push(file);
    } else if (lowerPath.endsWith('visual.json')) {
      visualJsonFiles.push(file);
    } else if (lowerPath.endsWith('report.json')) {
      reportJsonFiles.push(file);
    } else if (lowerPath.endsWith('reportextensions.json') || (lowerPath.includes('/bookmarks/') && lowerPath.endsWith('.json'))) {
      reportLevelFiles.push(file);
    }
  }

  // Post-process: compute in_relationship signal by matching columns to relationship
  // endpoints (mirrors pbiscan.canonical.builder.CanonicalBuilder._build_columns).
  // Runs after both the model.bim pass and the TMDL pass so it applies to either source.
  {
    const relColumnKeys = new Set<string>();
    for (const rel of relationships) {
      relColumnKeys.add(`${rel.from_table.toLowerCase()}|${rel.from_column.toLowerCase()}`);
      relColumnKeys.add(`${rel.to_table.toLowerCase()}|${rel.to_column.toLowerCase()}`);
    }
    for (const tbl of tables) {
      for (const col of tbl.columns) {
        col.in_relationship = relColumnKeys.has(`${tbl.name.toLowerCase()}|${col.name.toLowerCase()}`);
      }
    }
  }

  // Build the Unified Semantic Reference Index (mirrors
  // pbiscan.canonical.builder.CanonicalBuilder._build_semantic_references):
  // Calculation Group DAX, Field Parameter NAMEOF() bindings, and RLS
  // tablePermission expressions all activate DAX reachability roots the same
  // way a visual binding does.
  const semanticRefs = new SemanticReferenceIndex();

  for (const entry of calcGroupEntries) {
    semanticRefs.addMany(extractCalcGroupReferences(entry.table, entry.items, `${entry.table}.tmdl`));
  }

  const knownMeasureNames = new Set(measures.map((m) => m.name));
  const knownColumnNames = new Set(tables.flatMap((t) => t.columns.map((c: any) => c.name)));
  for (const src of mSources) {
    semanticRefs.addMany(
      extractFieldParamReferences(src.table, src.source, knownMeasureNames, knownColumnNames, `${src.table} partition`)
    );
  }

  // Model expressions (mirrors CanonicalBuilder._model_expression_references): a measure named in a
  // calculated table, a partition source or a measure's format-string/KPI/detail-rows DAX is in use.
  {
    const lookup = new Map([...knownMeasureNames].map((n) => [n.toLowerCase(), n]));
    const seen = new Set<string>();
    for (const src of modelExprSources) {
      const sourceObject = src.owner !== undefined ? `${src.table}[${src.owner}] properties` : `${src.table} partition`;
      // NAMEOF('Table'[Name]) entries belong to the field-parameter extractor; do not count them twice.
      for (const name of bracketNames(src.text.replace(NAMEOF_CALL, ' '))) {
        const target = lookup.get(name.trim().toLowerCase());
        if (!target || (src.owner !== undefined && target.toLowerCase() === src.owner.toLowerCase())) continue;
        const key = `${target}|${sourceObject}`;
        if (seen.has(key)) continue;
        seen.add(key);
        semanticRefs.add({
          target_name: target, target_type: 'measure', source_type: 'model_expression',
          source_object: sourceObject, source_file: '', source_expression: src.text.slice(0, 200),
          activates_root: true, confidence: 100,
        });
      }
    }
  }

  semanticRefs.addMany(roleReferences);
  if (bimRoles.length) {
    semanticRefs.addMany(extractRlsBimReferences(bimRoles, 'model.bim'));
  }

  // Build page/visual data (measure refs + hidden-page-aware visual/slicer counts)
  // from whichever report format is present — legacy report.json or modern PBIR
  // page.json + visual.json files.
  const visualMeasureRefs = new Set<string>();
  const columnRefs: ColumnRefIndex = { visuals: new Map(), pages: new Map() };
  // Report-side references are also recorded for the scan output, where Studio
  // shows them as unused-measure evidence. D004 below reads visualMeasureRefs.
  const reportRefs: SemanticReference[] = [];
  const reportRef: ReportRefSink = (target, sourceType, sourceObject) => {
    reportRefs.push({
      target_name: target, target_type: 'measure', source_type: sourceType,
      source_object: sourceObject, source_file: '', activates_root: true, confidence: 100,
    });
  };
  processLegacyReportJson(reportJsonFiles, pages, visualMeasureRefs, unreadFiles, reportRef, columnRefs);
  processModernPbirPages(pageJsonFiles, visualJsonFiles, pages, visualMeasureRefs, unreadFiles, reportRef, columnRefs);
  // Page/report-level filters, bookmarks and report-level ("thin report") measures
  // (mirrors PBIPReader._parse_report_level + CanonicalBuilder steps 1b-1d)
  const extensionNames = new Set<string>(); // report-level measures: not part of the model, but not broken either
  processReportLevelReferences(reportJsonFiles, reportLevelFiles, knownMeasureNames, visualMeasureRefs, unreadFiles, reportRef, extensionNames);
  // Visual bindings and report-side references go first, in CanonicalBuilder._build_semantic_references order.
  const visualRefs: SemanticReference[] = pages.flatMap((p) => (p.visuals || []).flatMap((v) =>
    v.measure_refs.map((target): SemanticReference => ({
      target_name: target, target_type: 'measure', source_type: 'visual_projection',
      source_object: `${p.display_name || p.name}.${v.visual_type}`, source_file: '', activates_root: true, confidence: 100,
    }))
  ));
  semanticRefs.references.unshift(...visualRefs, ...reportRefs);

  // Build the DAX dependency graph (measures + calculated columns) for
  // multi-hop, cycle-safe D004 reachability — mirrors
  // pbiscan.canonical.dax_graph.build_dax_graph.
  const daxGraph = buildDaxGraph(
    measures.map((m) => ({ name: m.name, table: m.table, expression: m.expression })),
    calcCols.map((c) => ({ name: c.name, table: c.table, expression: c.expression }))
  );
  const activeRootMeasures = new Set<string>([...visualMeasureRefs, ...semanticRefs.activeRootMeasureNames()]);

  // 2. Run quality rules
  onProgress?.(0.66, 'Checking model rules');
  const findings: AuditFinding[] = [];

  // M001: Bidirectional
  for (const rel of relationships) {
    if (rel.cross_filter_direction?.toLowerCase().includes('both')) {
      findings.push({
        ...ruleMeta('MODEL_BIDIRECTIONAL'),
        title: 'Bi-directional relationship detected',
        issue: `Relationship between ${rel.from_table}[${rel.from_column}] and ${rel.to_table}[${rel.to_column}] is bi-directional.`,
        evidence: `${rel.from_table}[${rel.from_column}] <-> ${rel.to_table}[${rel.to_column}] (BothDirections)`,
        impact: 'Bidirectional relationships create ambiguity in filter propagation and increase DAX context transition overhead.',
        recommendation: 'Change to single-directional cross-filtering or evaluate using CROSSFILTER() in DAX.',
        location: `${rel.from_table}[${rel.from_column}] \u2194 ${rel.to_table}[${rel.to_column}]`,
      });
    }

    // M002: Many-to-Many
    if (rel.cardinality?.toLowerCase().includes('manytomany') || rel.cardinality?.toLowerCase().includes('both')) {
      findings.push({
        ...ruleMeta('MODEL_MANY_TO_MANY'),
        title: 'Many-to-many relationship detected',
        issue: `Many-to-many cardinality between ${rel.from_table} and ${rel.to_table}.`,
        evidence: `${rel.from_table}[${rel.from_column}] *..* ${rel.to_table}[${rel.to_column}]`,
        impact: 'Many-to-many relationships rely on hash tables in memory and introduce filter ambiguity.',
        recommendation: 'Introduce a distinct bridge dimension table to resolve into two 1:N relationships.',
        location: `${rel.from_table}[${rel.from_column}] \u2192 ${rel.to_table}[${rel.to_column}]`,
      });
    }

  }

  // M009: one-to-one relationships (mirrors pbiscan.rules.model.check_one_to_one)
  for (const rel of relationships) {
    if (['onetoone', 'one_to_one', '1:1', 'one:one'].includes((rel.cardinality || '').toLowerCase())) {
      findings.push({
        ...ruleMeta('MODEL_ONE_TO_ONE_RELATIONSHIP'),
        title: 'One-to-one relationship',
        issue: 'Two tables are joined by a relationship with one-to-one cardinality.',
        evidence: `${rel.from_table}[${rel.from_column}] \u2192 ${rel.to_table}[${rel.to_column}], cardinality=oneToOne`,
        impact: 'Two tables that match one row to one row usually describe the same thing. Keeping them apart adds a relationship and a join to every visual that uses both.',
        recommendation: 'Consider merging the two tables into one. Keep them separate only for a reason, such as row-level security on one of them.',
        location: `${rel.from_table}[${rel.from_column}] \u2192 ${rel.to_table}[${rel.to_column}]`,
      });
    }
  }

  // M010: inactive relationship no USERELATIONSHIP() activates (mirrors
  // pbiscan.rules.model.check_unused_inactive_relationships)
  {
    // Relationships to Auto Date/Time tables are managed by Power BI, so they are skipped.
    const AUTO_DATE_TABLE = /^(?:LocalDateTable_|DateTableTemplate_)/i;
    const inactive = relationships.filter(
      (r) => r.is_active === false && !AUTO_DATE_TABLE.test(r.from_table) && !AUTO_DATE_TABLE.test(r.to_table),
    );
    const used = inactive.length && !unreadFiles.length ? activatedRelationships(daxSearchTexts) : null;
    if (used) {
      for (const rel of inactive) {
        const key = pairKey(
          `${rel.from_table.toLowerCase()}\u0000${rel.from_column.toLowerCase()}`,
          `${rel.to_table.toLowerCase()}\u0000${rel.to_column.toLowerCase()}`,
        );
        if (used.has(key)) continue;
        findings.push({
          ...ruleMeta('MODEL_UNUSED_INACTIVE_RELATIONSHIP'),
          title: 'Inactive relationship that no measure uses',
          issue: 'A relationship is inactive and no USERELATIONSHIP() call in the project names it.',
          evidence: `${rel.from_table}[${rel.from_column}] \u2192 ${rel.to_table}[${rel.to_column}] is inactive and no USERELATIONSHIP() call in this project names it`,
          impact: 'An inactive relationship does nothing until a measure switches it on with USERELATIONSHIP(). One that nothing names is clutter.',
          recommendation: 'Delete it if nothing needs it, or add USERELATIONSHIP() to the measure that should use it. Suppress this finding if another report uses it.',
          location: `${rel.from_table}[${rel.from_column}] \u2192 ${rel.to_table}[${rel.to_column}]`,
        });
      }
    }
  }

  // M005: Fact-to-fact relationships (mirrors pbiscan.rules.model.check_fact_to_fact)
  {
    const measureTables = new Set(measures.map((m) => m.table));
    for (const rel of relationships) {
      const fromHasMeasures = measureTables.has(rel.from_table);
      const toHasMeasures = measureTables.has(rel.to_table);
      if (!fromHasMeasures || !toHasMeasures) continue;
      // A standard many-to-one has a unique "one" side, a dimension whatever it is called.
      // Only many-to-many and one-to-one links can join two fact tables directly.
      const card = (rel.cardinality || '').toLowerCase();
      if (card !== 'manytomany' && card !== 'onetoone') continue;

      const fromLooksLikeDim = looksLikeDimensionName(rel.from_table);
      const toLooksLikeDim = looksLikeDimensionName(rel.to_table);

      if (!fromLooksLikeDim && !toLooksLikeDim) {
        findings.push({
          ...ruleMeta('MODEL_FACT_TO_FACT'),
          title: 'Potential fact-to-fact relationship detected',
          issue: `Both '${rel.from_table}' and '${rel.to_table}' contain measures and neither matches a dimension naming pattern.`,
          evidence: `${rel.from_table} -> ${rel.to_table}: both tables contain measures and neither matches a dimension naming pattern.`,
          impact: 'Direct relationships between transactional fact tables can produce inconsistent aggregation results.',
          recommendation: 'Introduce a shared dimension table to relate these facts, or confirm the relationship is intentional.',
          location: `${rel.from_table} \u2192 ${rel.to_table}`,
        });
      }
    }
  }

  // M003: No dedicated Date table (mirrors pbiscan.rules.model.check_no_date_table)
  if (tables.length > 0) {
    const hasDateTable = tables.some((t) => t.is_date_table || looksLikeDateTableName(t.name));
    if (!hasDateTable) {
      findings.push({
        ...ruleMeta('MODEL_NO_DATE_TABLE'),
        title: 'No dedicated Date dimension table found',
        issue: 'No table is marked as a Date Table and no table matches date-dimension naming or data-category signals.',
        evidence: `Tables found: ${tables.map((t) => t.name).join(', ')}`,
        impact: 'Without a marked Date table, time-intelligence DAX functions (e.g. TOTALYTD, SAMEPERIODLASTYEAR) may behave unpredictably. This is a guess from table names and column categories, not a check of your data.',
        recommendation: 'Mark a dedicated table as the Date Table in Model view, or create one if missing.',
        location: undefined,
      });
    }
  }

  // M004: High-cardinality columns (mirrors pbiscan.rules.model.check_high_cardinality)
  for (const tbl of tables) {
    for (const col of tbl.columns) {
      const dtype = (col.data_type || '').toLowerCase();
      if ((dtype === 'string' || dtype === 'text') && col.is_unique && !col.in_relationship) {
        findings.push({
          ...ruleMeta('MODEL_HIGH_CARDINALITY'),
          title: 'Potential high-cardinality column',
          issue: `Column '${tbl.name}[${col.name}]' is a unique string/text column not used in any relationship.`,
          evidence: `${tbl.name}[${col.name}]: dataType=${col.data_type}, isUnique=${col.is_unique}, inRelationship=${col.in_relationship}`,
          impact: 'High-cardinality string columns inflate VertiPaq dictionary size and memory footprint. This is a guess from the column type and properties, not a count of its distinct values.',
          recommendation: 'Consider removing, hashing, or splitting the column if it is not needed for reporting.',
          location: `${tbl.name}[${col.name}]`,
        });
      }
    }
  }

  // M006: Hardcoded Data Sources (Power Query M)
  // Mirrors pbiscan.rules.model._LOCAL_USER_PATH_PATTERN exactly: a quoted drive-letter path on
  // any drive, or a quoted /users/, /home/ or /volumes/ path. A bare "C:\" or "https://" is NOT
  // enough (the latter false-positived against the old ad hoc substring checks).
  const LOCAL_USER_PATH_PATTERN = /["'](?:[a-zA-Z]:[\\/][^"']+|(?:\/users\/|\/home\/|\/volumes\/)[^"']*)["']/i;
  for (const src of mSources) {
    const s = src.source;
    if (LOCAL_USER_PATH_PATTERN.test(s)) {
      findings.push({
        ...ruleMeta('M_HARDCODED_DATA_SOURCE'),
        title: 'Hardcoded local file path in Power Query data source',
        issue: `Table '${src.table}' references a hardcoded local machine file path in its M partition query.`,
        evidence: `Partition M query references local path: ${src.source.substring(0, 120)}...`,
        impact: 'Hardcoded local file paths fail in automated Power BI Gateway or Cloud Scheduled Refresh.',
        recommendation: 'Convert hardcoded file paths to Power Query Parameters or SharePoint/OneDrive URLs.',
        location: `Table: ${src.table}`,
      });
    }
  }

  // M008: Network share or local server in a partition source (mirrors
  // pbiscan.rules.model.check_local_or_network_sources).
  const UNC_PATH_PATTERN = /"\\\\[^\\/"\s]+[\\/][^"]*"/g;
  const LOCAL_SERVER_PATTERN =
    /\b(?:Sql\.Databases?|PostgreSQL\.Database|MySQL\.Database|Oracle\.Database|AnalysisServices\.Databases?)\s*\(\s*("(?:localhost|127\.0\.0\.1|\(local\)|\.|\(localdb\))(?:[\\,:][^"]*)?")/gi;
  for (const src of mSources) {
    const found = [
      ...[...src.source.matchAll(UNC_PATH_PATTERN)].map((m) => m[0]),
      ...[...src.source.matchAll(LOCAL_SERVER_PATTERN)].map((m) => m[1]),
    ];
    if (!found.length) continue;
    const shown = found.slice(0, 3).join(', ');
    const more = found.length > 3 ? ` and ${found.length - 3} more` : '';
    findings.push({
      ...ruleMeta('M_LOCAL_OR_NETWORK_SOURCE'),
      title: 'Network share or local server in a data source',
      issue: `Table '${src.table}' reads from a network share or a database server on this machine.`,
      evidence: `Table '${src.table}' reads from a network share or local server: ${shown}${more}`,
      impact: 'A refresh in the Power BI service needs a gateway that can reach the share, or that runs on the server itself.',
      recommendation: 'Check the gateway can reach it, or move the data to a cloud source and use a parameter for the path or server.',
      location: `Table: ${src.table}`,
    });
  }

  // M007: Auto-Date Tables (mirrors pbiscan.rules.model.check_auto_datetime_bloat —
  // only LocalDateTable_* prefixed tables count, not any table with "date" in its name)
  const hasAutoDate = tables.some((tbl) => tbl.name.toLowerCase().startsWith('localdatetable_'));
  if (hasAutoDate) {
    findings.push({
      ...ruleMeta('MODEL_AUTO_DATETIME_BLOAT'),
      title: 'Auto Date/Time feature enabled generating hidden tables',
      issue: 'Semantic model contains auto-generated LocalDateTable_* hidden date hierarchies.',
      evidence: 'Model contains LocalDateTable_* tables generated by default Auto Date/Time.',
      impact: 'Auto Date/Time creates hidden tables for every date column, bloating file size and RAM footprint.',
      recommendation: 'Disable "Auto Date/Time" in Power BI Options and use a single centralized Date dimension.',
      location: 'Model',
    });
  }

  // D002: Excessive Calc Columns (hidden and internal tables, such as auto date tables, are skipped,
  // as in pbiscan.rules.dax.check_excessive_calc_columns)
  for (const tbl of tables) {
    if (tbl.hidden) continue;
    if (tbl.calc_cols_count > 4) {
      findings.push({
        ...ruleMeta('DAX_EXCESSIVE_CALC_COLUMNS'),
        title: 'Excessive calculated columns on table',
        issue: `Table '${tbl.name}' has ${tbl.calc_cols_count} calculated columns, exceeding the threshold of 4.`,
        evidence: `${tbl.name} contains ${tbl.calc_cols_count} calculated columns.`,
        impact: 'Calculated columns consume uncompressed VertiPaq RAM and slow down model refresh.',
        recommendation: 'Move calculations upstream to Power Query (M) or SQL ETL.',
        location: `Table: ${tbl.name}`,
      });
    }
  }

  // D001: Suspicious DAX Patterns (mirrors pbiscan.rules.dax.check_suspicious_dax —
  // driven purely by the three regex patterns in rules.config.json; one finding per
  // measure, first match wins. No ad hoc "naked division" or "/0" heuristics.)
  const SUSPICIOUS_DAX_PATTERNS: [RegExp, string][] = [
    [/FILTER\s*\(\s*ALL\s*\(/is, 'FILTER(ALL(...)) — consider CALCULATE with filter arguments'],
    [/\bEARLIER\s*\(/is, 'EARLIER() — legacy iterator function; consider VAR/RETURN instead'],
    [/CALCULATE\s*\(.*?CALCULATE\s*\(/is, 'Nested CALCULATE() — verify context-transition behaviour'],
  ];
  const NESTED_CALCULATE_SOURCE = String.raw`CALCULATE\s*\(.*?CALCULATE\s*\(`;
  for (const m of measures) {
    const code = daxCodeOnly(m.expression);
    for (const [pattern, description] of SUSPICIOUS_DAX_PATTERNS) {
      // Nesting needs paren-depth tracking; a regex also matches sequential calls.
      const matched = pattern.source === NESTED_CALCULATE_SOURCE
        ? hasNestedCalculate(m.expression)
        : pattern.test(code);
      if (matched) {
        findings.push({
          ...ruleMeta('DAX_SUSPICIOUS_PATTERN'),
          title: 'Suspicious DAX pattern detected',
          issue: `Measure '${m.name}' [${m.table}]: ${description}`,
          evidence: `Measure '${m.name}' [${m.table}]: ${description}`,
          impact: 'Indicates a pattern worth reviewing; does not by itself prove a performance problem.',
          recommendation: 'Review the flagged expression against the suggested alternative pattern.',
          location: `Measure: ${m.name}`,
        });
        break;
      }
    }
  }

  // D003: Duplicate Measures
  const normalizedMap = new Map<string, MeasureInfo[]>();
  for (const m of measures) {
    const norm = normalizeDaxExpression(m.expression);
    if (norm.length > 5) {
      const list = normalizedMap.get(norm) || [];
      list.push(m);
      normalizedMap.set(norm, list);
    }
  }
  for (const [_, list] of normalizedMap.entries()) {
    if (list.length > 1) {
      const names = list.map((m) => `${m.table}[${m.name}]`).join(', ');
      findings.push({
        ...ruleMeta('DAX_DUPLICATE_MEASURE'),
        title: 'Duplicate measure logic detected',
        issue: `Multiple measures contain identical normalized expressions: ${names}`,
        evidence: list[0].expression,
        impact: 'Redundant measures create maintenance overhead and duplicate cache footprint.',
        recommendation: 'Consolidate duplicate measures into a single reusable measure.',
        location: names,
      });
    }
  }

  // D004: Unused Measures (mirrors pbiscan.rules.dax.check_unused_measures — multi-hop,
  // cycle-safe DaxDependencyGraph.is_reachable_from_visual against the combined root set
  // of visual bindings + calc group / field parameter / RLS semantic references, instead
  // of a shallow one-hop cross-measure regex scan.) Skipped entirely when any file could
  // not be read: that file may be the only place a measure is used.
  const warnings: string[] = unreadFiles.map((path) => `Skipped ${path}: could not be parsed`);
  if (unreadFiles.length) {
    warnings.push(
      `DAX_UNUSED_MEASURE was not checked: ${unreadFiles.length} project file(s) could not be read, ` +
      'and any of them could use a measure that would otherwise look unused.'
    );
    warnings.push(
      `REPORT_MISSING_MEASURE was not checked: ${unreadFiles.length} project file(s) could not be read, ` +
      'so the list of measures the model defines may be incomplete.'
    );
    warnings.push(
      `REPORT_MISSING_COLUMN was not checked: ${unreadFiles.length} project file(s) could not be read, ` +
      'so the list of columns the model defines may be incomplete.'
    );
  }
  for (const m of unreadFiles.length ? [] : measures) {
    const isUsed = daxGraph.isReachableFromVisual(m.name, activeRootMeasures);
    if (!isUsed) {
      findings.push({
        ...ruleMeta('DAX_UNUSED_MEASURE'),
        title: 'Potentially unused measure',
        issue: `Measure '${m.name}' is not placed in any report visuals and not referenced by other measures.`,
        evidence: `Measure '${m.name}' in ${m.table}: 0 downstream visual or DAX references found.`,
        impact: 'Unused measures bloat the model field list.',
        recommendation: 'Review and remove or hide if not needed for ad-hoc analysis.',
        location: `Measure: ${m.name}`,
      });
    }
  }

  // D005: IFERROR / ISERROR (mirrors pbiscan.rules.dax.check_iferror_usage; calls inside
  // comments, text literals and names are ignored, one finding per measure.)
  for (const m of measures) {
    const code = walkDax(m.expression, true, 'all');
    const functions = [...new Set([...code.matchAll(/\b(IFERROR|ISERROR)\s*\(/gi)].map((x) => x[1].toUpperCase()))].sort();
    if (functions.length) {
      findings.push({
        ...ruleMeta('DAX_IFERROR_USAGE'),
        title: 'IFERROR or ISERROR used in a measure',
        issue: 'A measure calls IFERROR() or ISERROR() to catch an error.',
        evidence: `Measure '${m.name}' [${m.table}]: uses ${functions.join(', ')}()`,
        impact: 'These functions can slow a measure down and hide errors that point at bad data or wrong logic.',
        recommendation: 'Test for the specific case instead, for example DIVIDE() for division or ISBLANK() for missing values.',
        location: `Measure: ${m.name}`,
      });
    }
  }

  // D006: Measures without a format string (mirrors pbiscan.rules.dax.check_missing_format_string;
  // one finding per table; hidden, dynamically formatted and text-returning measures are skipped.)
  const unformattedByTable = new Map<string, string[]>();
  for (const m of measures) {
    if (m.hidden || m.format_string || m.dynamic_format || returnsText(m.expression)) continue;
    const names = unformattedByTable.get(m.table) ?? [];
    names.push(m.name);
    unformattedByTable.set(m.table, names);
  }
  for (const [table, names] of unformattedByTable) {
    const shown = names.slice(0, MAX_NAMED_MEASURES).map((n) => `'${n}'`).join(', ');
    const more = names.length > MAX_NAMED_MEASURES ? ` and ${names.length - MAX_NAMED_MEASURES} more` : '';
    findings.push({
      ...ruleMeta('DAX_MISSING_FORMAT_STRING'),
      title: 'Measures without a format string',
      issue: 'A table has visible measures with no format string.',
      evidence: `Table '${table}': ${names.length} visible measure(s) have no format string: ${shown}${more}`,
      impact: 'Without a format string a measure shows as a raw number in every visual, and each report author has to format it by hand.',
      recommendation: 'Set a format string on each listed measure that returns a number. Measures that return text need none.',
      location: `Table: ${table}`,
    });
  }

  // D007: division with the "/" operator (mirrors pbiscan.rules.dax.check_division_operator)
  for (const m of measures) {
    const n = countUnsafeDivisions(m.expression);
    if (n) {
      findings.push({
        ...ruleMeta('DAX_DIVISION_OPERATOR'),
        title: 'Division with the / operator',
        issue: 'A measure divides with the / operator by something that is not a fixed number.',
        evidence: `Measure '${m.name}' [${m.table}]: ${n} division(s) with '/' by something that is not a fixed number`,
        impact: 'If the divisor is zero, / returns infinity or NaN, which shows as an error value or an odd number. DIVIDE() returns a blank instead.',
        recommendation: 'Use DIVIDE(numerator, denominator). Division by a fixed number such as 100 can stay as it is.',
        location: `Measure: ${m.name}`,
      });
    }
  }

  // D008: IF nested four or more levels deep (mirrors pbiscan.rules.dax.check_deep_nested_if)
  for (const m of measures) {
    const depth = maxIfDepth(m.expression);
    if (depth >= MAX_IF_DEPTH) {
      findings.push({
        ...ruleMeta('DAX_DEEP_NESTED_IF'),
        title: 'IF nested four or more levels deep',
        issue: 'A measure nests IF() calls four or more levels deep.',
        evidence: `Measure '${m.name}' [${m.table}]: IF() is nested ${depth} levels deep (threshold: ${MAX_IF_DEPTH})`,
        impact: 'A long chain of nested IF() is hard to read and easy to get wrong when a branch changes.',
        recommendation: 'Rewrite the chain with SWITCH(), for example SWITCH(TRUE(), condition1, result1, ..., else_result), and move repeated parts into VAR.',
        location: `Measure: ${m.name}`,
      });
    }
  }

  // D009: SUMMARIZE used to add columns (mirrors pbiscan.rules.dax.check_summarize_expression_columns)
  for (const m of measures) {
    const added = countSummarizeExpressionColumns(m.expression);
    if (added) {
      findings.push({
        ...ruleMeta('DAX_SUMMARIZE_EXPRESSION_COLUMNS'),
        title: 'SUMMARIZE used to add columns',
        issue: 'A measure calls SUMMARIZE() with extra "name", expression arguments, so SUMMARIZE both groups and calculates.',
        evidence: `Measure '${m.name}' [${m.table}]: SUMMARIZE() adds ${added} column(s) with a name and an expression`,
        impact: 'SUMMARIZE is meant for grouping. Adding calculated columns inside it can be slower and, in some filter contexts, return wrong numbers.',
        recommendation: 'Group with SUMMARIZE and add the columns with ADDCOLUMNS(SUMMARIZE(Table, Table[Column]), "Name", expression).',
        location: `Measure: ${m.name}`,
      });
    }
  }

  // D010: HASONEVALUE then VALUES on the same column (mirrors pbiscan.rules.dax.check_hasonevalue_values)
  for (const m of measures) {
    const columns = hasOneValueValuesColumns(m.expression);
    if (columns.length) {
      findings.push({
        ...ruleMeta('DAX_HASONEVALUE_VALUES'),
        title: 'HASONEVALUE and VALUES can be SELECTEDVALUE',
        issue: 'A measure tests a column with HASONEVALUE() and then reads it with VALUES() or DISTINCT().',
        evidence: `Measure '${m.name}' [${m.table}]: HASONEVALUE and VALUES on ${columns.join(', ')}`,
        impact: 'That pair means "if the column has one value, return it", which SELECTEDVALUE() does in one call.',
        recommendation: 'Replace IF(HASONEVALUE(col), VALUES(col), alternate) with SELECTEDVALUE(col, alternate).',
        location: `Measure: ${m.name}`,
      });
    }
  }

  // R005: visible page with no visuals (mirrors pbiscan.rules.report.check_empty_pages)
  for (const p of pages) {
    if (p.is_hidden || p.visual_count !== 0) continue;
    findings.push({
      ...ruleMeta('REPORT_EMPTY_PAGE'),
      title: 'Page with no visuals',
      issue: 'A visible report page contains no visuals.',
      evidence: `Page '${p.display_name}' has no visuals.`,
      impact: 'Readers can open a blank page, which looks unfinished. It is usually a leftover from editing.',
      recommendation: 'Delete the page if it is a leftover, or hide it until it has content.',
      location: `Page: ${p.display_name}`,
    });
  }

  // R001 & R002: Visual & Slicer Bloat (hidden pages excluded, mirrors
  // pbiscan.rules.report — both check_visual_bloat and check_slicer_bloat skip
  // pages where visibility != 0)
  onProgress?.(0.88, 'Checking report pages');
  for (const p of pages) {
    if (p.is_hidden) continue;
    if (p.visual_count > 15) {
      findings.push({
        ...ruleMeta('REPORT_VISUAL_BLOAT'),
        title: 'Visual bloat detected on page',
        issue: `Page '${p.display_name}' has ${p.visual_count} visuals, exceeding the limit of 15.`,
        evidence: `Page '${p.display_name}' contains ${p.visual_count} visuals.`,
        impact: 'High visual counts generate concurrent DAX queries that spike page render latency.',
        recommendation: 'Consolidate visuals using multi-row cards or split into drill-through tabs.',
        location: `Page: ${p.display_name}`,
      });
    }
    if (p.slicer_count > 6) {
      findings.push({
        ...ruleMeta('REPORT_SLICER_BLOAT'),
        title: 'Excessive slicers on page',
        issue: `Page '${p.display_name}' has ${p.slicer_count} slicers, exceeding the threshold of 6.`,
        evidence: `Page '${p.display_name}' contains ${p.slicer_count} slicers.`,
        impact: 'Excessive slicers generate redundant query overhead on initial page load.',
        recommendation: 'Use the native Power BI Filter Pane or sync slicers across pages.',
        location: `Page: ${p.display_name}`,
      });
    }
  }

  // R003: a visual or page filter uses a measure that no model measure and no report-level measure
  // defines (mirrors pbiscan.rules.report.check_missing_measures). Matched by name, case-insensitively,
  // so a measure that exists on another table is not flagged. Not checked for a project with no local
  // model (a thin report) or with unreadable files, where the measure list may be incomplete.
  if (tables.length > 0 && unreadFiles.length === 0) {
    const known = new Set<string>([...measures.map((m) => m.name.toLowerCase()), ...[...extensionNames].map((n) => n.toLowerCase())]);
    // lowercase name -> name as written, pages in use, one hidden flag per use
    const missing = new Map<string, { name: string; pages: string[]; flags: boolean[] }>();
    const note = (name: string, where: string, hidden: boolean) => {
      let entry = missing.get(name.toLowerCase());
      if (!entry) { entry = { name, pages: [], flags: [] }; missing.set(name.toLowerCase(), entry); }
      if (!entry.pages.includes(where)) entry.pages.push(where);
      entry.flags.push(hidden);
    };
    // Visuals come from the page model, which knows whether each one is hidden.
    for (const p of pages) {
      for (const v of p.visuals || []) {
        for (const ref of v.measure_refs) {
          if (!known.has(ref.toLowerCase())) note(ref, p.display_name || p.name, !!v.hidden);
        }
      }
    }
    // Page filter panes have no hidden state: a missing measure there always shows.
    for (const ref of semanticRefs.references) {
      if (ref.target_type !== 'measure' || ref.source_type !== 'visual_filter' || known.has(ref.target_name.toLowerCase())) continue;
      // source_object is "<page label>.filters"
      const dot = ref.source_object ? ref.source_object.lastIndexOf('.') : -1;
      note(ref.target_name, ref.source_object ? (dot >= 0 ? ref.source_object.slice(0, dot) : ref.source_object) : 'the report', false);
    }
    for (const { name, pages: seen, flags } of missing.values()) {
      const shown = seen.slice(0, 3).map((p) => `'${p}'`).join(', ') + (seen.length > 3 ? ` and ${seen.length - 3} more` : '');
      let evidence = `Measure '${name}' is used on ${seen.length === 1 ? 'page' : 'pages'} ${shown}, but the model and the report define no measure with that name.`;
      if (flags.every(Boolean)) evidence += ' Every visual that uses it is hidden, so no error shows until one is revealed, for example by a bookmark.';
      else if (flags.some(Boolean)) evidence += ' Some of these visuals are hidden.';
      findings.push({
        ...ruleMeta('REPORT_MISSING_MEASURE'),
        title: 'Visual uses a measure the model does not have',
        issue: 'A visual or page filter uses a measure that no longer exists in the semantic model, and no report-level measure has that name either.',
        evidence,
        impact: "Power BI cannot resolve a field that is not in the model. A visible visual shows \"Something's wrong with one or more fields\" instead of data, and a hidden visual fails the same way when it is revealed, for example by a bookmark or button. The measure was most likely deleted or renamed in the model while the report kept the old name.",
        recommendation: 'Open the report in Power BI Desktop, select the affected visual, and either re-point it to the measure it should use or restore the measure in the model.',
        location: `Measure: ${name}`,
      });
    }
  }

  // R004: a visual or page filter uses a column its table no longer has (mirrors
  // pbiscan.rules.report.check_missing_columns). A column is present when its table has a column, a
  // calculated column or a measure of that name (case-insensitive). Only tables the model defines, with
  // known columns, are checked; Power BI's generated date tables are skipped. Not checked for a thin
  // report or when a file could not be read.
  if (tables.length > 0 && unreadFiles.length === 0) {
    const knownColumns = new Map<string, Set<string>>();
    for (const t of tables) {
      const lower = t.name.toLowerCase();
      if (lower.startsWith('localdatetable_') || lower.startsWith('datetabletemplate_')) continue;
      const names = knownColumns.get(lower) ?? new Set<string>();
      for (const c of t.columns) names.add(c.name.toLowerCase());
      knownColumns.set(lower, names);
    }
    for (const c of calcCols) knownColumns.get(c.table.toLowerCase())?.add(c.name.toLowerCase());
    for (const m of measures) knownColumns.get(m.table.toLowerCase())?.add(m.name.toLowerCase());

    const missingColumns = new Map<string, { table: string; column: string; pages: string[]; flags: boolean[] }>();
    const noteColumn = (table: string, column: string, where: string, hidden: boolean) => {
      const names = knownColumns.get(table.toLowerCase());
      if (!names || names.size === 0 || names.has(column.toLowerCase())) return; // unknown table, or one with no known columns
      const key = `${table.toLowerCase()}\u0000${column.toLowerCase()}`;
      let entry = missingColumns.get(key);
      if (!entry) { entry = { table, column, pages: [], flags: [] }; missingColumns.set(key, entry); }
      if (!entry.pages.includes(where)) entry.pages.push(where);
      entry.flags.push(hidden);
    };
    for (const p of pages) {
      const where = p.display_name || p.name;
      for (const v of p.visuals || []) {
        for (const [table, column] of columnRefs.visuals.get(v) ?? []) noteColumn(table, column, where, !!v.hidden);
      }
      for (const [table, column] of columnRefs.pages.get(p) ?? []) noteColumn(table, column, where, false);
    }
    for (const { table, column, pages: seen, flags } of missingColumns.values()) {
      const shown = seen.slice(0, 3).map((p) => `'${p}'`).join(', ') + (seen.length > 3 ? ` and ${seen.length - 3} more` : '');
      let evidence = `Column '${column}' of table '${table}' is used on ${seen.length === 1 ? 'page' : 'pages'} ${shown}, but that table has no column or measure with that name.`;
      if (flags.every(Boolean)) evidence += ' Every visual that uses it is hidden, so no error shows until one is revealed, for example by a bookmark.';
      else if (flags.some(Boolean)) evidence += ' Some of these visuals are hidden.';
      findings.push({
        ...ruleMeta('REPORT_MISSING_COLUMN'),
        title: 'Visual uses a column the table does not have',
        issue: 'A visual or page filter uses a column that no longer exists in its table in the semantic model.',
        evidence,
        impact: "Power BI cannot resolve a field that is not in the model. A visible visual shows \"Something's wrong with one or more fields\" instead of data, and a hidden visual fails the same way when it is revealed, for example by a bookmark or button. The column was most likely deleted or renamed in the model, or in the query that loads it, while the report kept the old name.",
        recommendation: 'Open the report in Power BI Desktop, select the affected visual or filter, and either re-point it to the column it should use or restore the column in the model.',
        location: `Column: ${table}[${column}]`,
      });
    }
  }

  // Apply pbiscan.suppressions.json from the project root (the shallowest copy)
  const suppressionsFile = validFiles
    .filter((f) => f.name.toLowerCase() === SUPPRESSIONS_FILENAME)
    .sort((a, b) => a.path.split('/').length - b.path.split('/').length)[0];
  if (suppressionsFile) {
    applySuppressions(findings, loadSuppressions(suppressionsFile.content, suppressionsFile.path, warnings));
  }

  // Calculate Scores
  onProgress?.(0.97, 'Scoring');
  const scores = calculateClientScores(findings);

  return {
    report_name: projectName,
    source_path: projectName,
    scores,
    findings,
    tables: tables.filter(t => !t.name.toLowerCase().includes('localdatetable') && !t.name.toLowerCase().includes('datetabletemplate')),
    relationships,
    measures,
    calculated_columns: calcCols,
    pages,
    warnings,
    semantic_references: {
      total_count: semanticRefs.references.length,
      active_roots: [...activeRootMeasures],
      references: semanticRefs.references.map((r) => ({
        target_name: r.target_name,
        target_table: r.target_table ?? null,
        target_type: r.target_type,
        source_type: r.source_type,
        source_object: r.source_object,
        source_file: r.source_file,
        source_expression: r.source_expression ?? null,
        activates_root: r.activates_root,
      })),
    },
    dax_graph: serializeDaxGraph(daxGraph, measures),
    summary: {
      total_findings: findings.length,
      table_count: tables.length,
      measure_count: measures.length,
      relationship_count: relationships.length,
      page_count: pages.length,
    },
  };
}

function _detectIsUnique(col: any): boolean {
  if (col.isUnique || col.isKey) return true;
  if (Array.isArray(col.annotations)) {
    for (const ann of col.annotations) {
      if (ann.name === 'PBI_IsUnique' && String(ann.value).toLowerCase() === 'true') return true;
    }
  }
  return false;
}

/** Returns the model.bim `model.roles` array (raw TMSL) for RLS extraction, or null if the file can't be parsed. */
function parseModelBim(
  content: string,
  tables: TableInfo[],
  relationships: RelationshipInfo[],
  measures: MeasureInfo[],
  calcCols: CalculatedColumnInfo[],
  mSources: { table: string; source: string }[],
  calcGroupEntries: CalcGroupEntry[],
  modelExprSources: ModelExprSource[]
): any[] | null {
  try {
    const data = JSON.parse(content);
    const model = data.model || data;

    if (model.tables && Array.isArray(model.tables)) {
      for (const t of model.tables) {
        const colList: any[] = [];
        let tMeasures = 0;
        let tCalcCols = 0;

        if (t.columns && Array.isArray(t.columns)) {
          for (const col of t.columns) {
            if (col.type === 'calculated' || col.expression) {
              tCalcCols++;
              calcCols.push({
                name: col.name,
                table: t.name,
                expression: Array.isArray(col.expression) ? col.expression.join('\n') : (col.expression || ""),
                data_type: col.dataType || 'string',
              });
            } else {
              colList.push({
                name: col.name,
                data_type: col.dataType || 'string',
                is_unique: _detectIsUnique(col),
                in_relationship: false,
                hidden: col.isHidden || false,
              });
            }
          }
        }

        if (t.measures && Array.isArray(t.measures)) {
          for (const m of t.measures) {
            tMeasures++;
            measures.push({
              name: m.name,
              table: t.name,
              expression: Array.isArray(m.expression) ? m.expression.join('\n') : (m.expression || ""),
              hidden: m.isHidden || false,
              format_string: String(m.formatString || '').trim(),
              dynamic_format: Boolean(m.formatStringDefinition),
            });
            for (const [key, value] of Object.entries(m)) {
              if (NON_EXPRESSION_MEASURE_KEYS.has(key)) continue;
              for (const text of stringsIn(value)) modelExprSources.push({ table: t.name, text, owner: m.name });
            }
          }
        }

        if (t.partitions && Array.isArray(t.partitions)) {
          t.partitions.forEach((part: any, partIndex: number) => {
            if (part.source && part.source.expression) {
              const expr = Array.isArray(part.source.expression) ? part.source.expression.join('\n') : part.source.expression;
              mSources.push({ table: t.name, source: expr });
              // pbiscan's BIM extractor reads only the first partition's source.
              if (partIndex === 0) modelExprSources.push({ table: t.name, text: expr });
            }
          });
        }

        // Calculation Group items (TMSL: table.calculationGroup.calculationItems[]).
        // NOTE: pbiscan's own BIM extractor has the same behavior mirrored here —
        // it doesn't map the raw TMSL `formatStringDefinition` key into the
        // extractor's `format_string`/`format_string_definition` fields, so
        // format-string-embedded bracket references are only picked up for
        // TMDL-sourced calc groups, not BIM-sourced ones. Matched here for parity.
        const calcGroup = t.calculationGroup;
        if (calcGroup && Array.isArray(calcGroup.calculationItems)) {
          calcGroupEntries.push({
            table: t.name,
            items: calcGroup.calculationItems.map((item: any) => ({
              name: item.name || 'UnknownItem',
              expression: Array.isArray(item.expression) ? item.expression.join('\n') : (item.expression || ''),
            })),
          });
        }

        tables.push({
          name: t.name,
          hidden: t.isHidden || false,
          is_date_table: looksLikeDateTableName(t.name) || ['time', 'date'].includes(String(t.dataCategory ?? '').toLowerCase()),
          column_count: colList.length,
          columns: colList,
          measures_count: tMeasures,
          calc_cols_count: tCalcCols,
        });
      }
    }

    if (model.relationships && Array.isArray(model.relationships)) {
      for (const r of model.relationships) {
        relationships.push({
          from_table: r.fromTable || "",
          from_column: r.fromColumn || "",
          to_table: r.toTable || "",
          to_column: r.toColumn || "",
          cardinality: r.cardinality || (r.fromCardinality && r.toCardinality ? `${r.fromCardinality}To${r.toCardinality}` : 'manyToOne'),
          cross_filter_direction: r.crossFilteringBehavior === 'bothDirections' ? 'both' : (r.crossFilteringBehavior || 'single'),
          is_active: r.isActive !== false,
        });
      }
    }

    return Array.isArray(model.roles) ? model.roles : [];
  } catch (e) {
    console.error("Failed to parse model.bim JSON:", e);
    return null;
  }
}

function _leadingTabDepth(rawLine: string): number {
  let n = 0;
  while (n < rawLine.length && rawLine[n] === '\t') n++;
  return n;
}

// TMDL name helpers — mirror pbiscan/extraction/tmdl_parser.py.

const TMDL_FENCE = '```';

/** Strip TMDL single quotes from a name, un-escaping doubled quotes ('' -> '). */
export function tmdlUnquote(s: string): string {
  s = s.trim();
  if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
  return s;
}

/** Split `Name = expression` at the first `=` outside a quoted name. */
export function tmdlSplitDeclaration(sig: string): [string, string | null] {
  let inQuote = false;
  for (let i = 0; i < sig.length; i++) {
    const ch = sig[i];
    if (ch === "'") inQuote = !inQuote;
    else if (ch === '=' && !inQuote) return [tmdlUnquote(sig.slice(0, i)), sig.slice(i + 1).trim()];
  }
  return [tmdlUnquote(sig), null];
}

/** Parse 'Table Name'.ColumnName or TableName.ColumnName. */
export function tmdlParseColRef(ref: string): [string, string] {
  const m = /^(?:'((?:[^']|'')*)'|([^.']+))\.(.*)$/s.exec(ref.trim());
  if (!m) return ['', ''];
  const table = m[1] !== undefined ? m[1].replace(/''/g, "'") : m[2];
  return [table, tmdlUnquote(m[3])];
}

/** Remove the ``` delimiters TMDL puts around verbatim multi-line expressions. */
function tmdlStripFence(expr: string): string {
  if (expr.startsWith(TMDL_FENCE)) {
    expr = expr.slice(TMDL_FENCE.length).trimEnd();
    if (expr.endsWith(TMDL_FENCE)) expr = expr.slice(0, -TMDL_FENCE.length);
  }
  return expr.trim();
}

/** If `line` is `keyword` followed by a space or tab, return the rest; else null. */
function tmdlKeyword(line: string, keyword: string): string | null {
  const next = line.charAt(keyword.length);
  return line.startsWith(keyword) && (next === ' ' || next === '\t') ? line.slice(keyword.length + 1).trim() : null;
}

/** Collect the body lines of a measure/calculationItem declared at `depth`:
 * every following line indented deeper, stopping at a blank line or a sibling.
 * A ``` fence is taken verbatim up to its closing ```, blank lines included. */
/** Boolean properties TMDL may write as a bare word (meaning true). Mirrors tmdl_parser._BARE_FLAGS. */
const TMDL_BARE_FLAGS = new Set([
  'isHidden', 'isSimpleMeasure', 'isKey', 'isNullable', 'isUnique', 'isDefaultLabel', 'isDefaultImage', 'isAvailableInMdx',
]);

function tmdlCollectBody(
  lines: string[], start: number, depth: number, inlineExpr: string | null, skip: (l: string) => boolean
): { body: string[]; next: number } {
  const body: string[] = inlineExpr ? [inlineExpr] : [];
  let j = start;
  if (inlineExpr === TMDL_FENCE) {
    while (j < lines.length) {
      const l = lines[j++].trim();
      body.push(l);
      if (l.endsWith(TMDL_FENCE)) break;
    }
  }
  // A `variation` block (a date column's hierarchy link) is a property, not DAX: skip its lines.
  // Mirrors tmdl_parser, which does the same for measures and calculated columns.
  let variationDepth: number | null = null;
  // Blank lines inside the expression stay part of it, as in tmdl_parser (a SWITCH written with a blank
  // line before it, or between its lines, is still one measure). A blank line ends the body only when the
  // next non-blank line is not indented deeper than the declaration.
  const bodyContinues = (k: number): boolean => {
    while (k < lines.length && lines[k].trim() === '') k++;
    return k < lines.length && _leadingTabDepth(lines[k]) > depth;
  };
  while (j < lines.length && (lines[j].trim() !== '' ? _leadingTabDepth(lines[j]) > depth : bodyContinues(j))) {
    if (lines[j].trim() === '') {
      body.push('');
      j++;
      continue;
    }
    const l = lines[j].trim();
    const lineDepth = _leadingTabDepth(lines[j]);
    if (variationDepth !== null && lineDepth > variationDepth) {
      j++;
      continue;
    }
    variationDepth = null;
    if (l === 'variation' || l.startsWith('variation ')) {
      variationDepth = lineDepth;
      j++;
      continue;
    }
    if (!skip(l)) body.push(l);
    j++;
  }
  return { body, next: j };
}

/** Returns false (and records nothing) when the file has no `table` declaration. */
function parseTableTmdl(
  content: string,
  tables: TableInfo[],
  measures: MeasureInfo[],
  calcCols: CalculatedColumnInfo[],
  mSources: { table: string; source: string }[],
  calcGroupEntries: CalcGroupEntry[],
  modelExprSources: ModelExprSource[]
): boolean {
  const lines = content.split(/\r\n|\r|\n/);
  let currentTable = '';
  let columns: any[] = [];
  const fileMeasures: Omit<MeasureInfo, 'table'>[] = [];
  const fileCalcCols: Omit<CalculatedColumnInfo, 'table'>[] = [];
  let inPartition = false;
  let partitionSource = "";
  let calcItems: CalcItem[] = [];
  // Table-level `dataCategory: Time` marks a date table; only before the first child declaration.
  let tableIsDate = false;
  let tableHidden = false;
  let seenChild = false;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const line = rawLine.trim();
    const tableSig = tmdlKeyword(line, 'table');
    if (/^(column|measure|calculationItem|partition)[ \t]/.test(line)) seenChild = true;
    // `table` is a top-level declaration; an indented one only counts as the first.
    if (tableSig !== null && (!/^[ \t]/.test(rawLine) || !currentTable)) {
      currentTable = tmdlUnquote(tableSig);
    } else if (!seenChild && /^dataCategory\s*:\s*(time|date)$/i.test(line)) {
      tableIsDate = true;
    } else if (!seenChild && (line === 'isHidden' || line === 'isHidden: true')) {
      tableHidden = true; // mirrors tmdl_parser: a table-level isHidden before any column or measure
    } else if (line.startsWith('partition ') || line.startsWith('partition\t')) {
      inPartition = true;
    } else if (inPartition) {
      partitionSource += line + "\n";
    } else if (line.startsWith('column ') || line.startsWith('column\t')) {
      // NOTE: pbiscan's own TMDL extractor does not parse `isKey`/annotations into a
      // uniqueness signal today (only the model.bim/database.json JSON path does via
      // _detect_is_unique) — so is_unique intentionally stays false here for strict
      // parity with the Python engine, even though this under-detects MODEL_HIGH_CARDINALITY
      // for TMDL-sourced projects. Fixing that is a Python-side gap, not a TS one.
      const [colName, expr] = tmdlSplitDeclaration(line.substring(7));
      if (expr !== null) {
        fileCalcCols.push({ name: colName, expression: tmdlStripFence(expr), data_type: 'string' });
      } else {
        columns.push({ name: colName, data_type: 'string', is_unique: false, in_relationship: false, hidden: false });
      }
    } else if (line.startsWith('measure ') || line.startsWith('measure\t')) {
      const [measureName, inlineExpr] = tmdlSplitDeclaration(line.substring(8));
      // Only lines MORE indented than the `measure` declaration itself belong to this
      // measure's body/metadata; a sibling `measure`/`column`/`partition` line at the
      // same depth ends it. (A prior version used a bare tab-prefix check, which never
      // stopped at sibling declarations and silently concatenated every subsequent
      // measure's DAX into the current one's expression.)
      let hidden = false;
      let formatString = '';
      let dynamicFormat = false;
      const { body } = tmdlCollectBody(
        lines, i + 1, _leadingTabDepth(rawLine), inlineExpr,
        // Mirrors tmdl_parser: only these `key:` properties and bare boolean flags are metadata.
        // Anything else under the measure, including `formatStringDefinition = ...`, stays in the
        // DAX so the references it makes (a dynamic format string calling another measure) are seen.
        (l) => {
          if (l === 'isHidden' || /^isHidden\s*:\s*(?!false\b)/i.test(l)) hidden = true;
          if (/^formatString\s*:/.test(l)) formatString = l.slice(l.indexOf(':') + 1).trim();
          // A dynamic format string is DAX, so it stays in the expression; this only records it.
          if (/^formatStringDefinition\s*[:=]/.test(l)) dynamicFormat = true;
          return /^(formatString|lineageTag|dataType|summarizeBy|displayFolder|isHidden)\s*:/.test(l)
            || TMDL_BARE_FLAGS.has(l) || l.startsWith('//') || /^annotation\s/.test(l);
        },
      );
      // A measure with no expression is dropped, as the Python builder does (`if name and expr`): it is
      // neither listed nor reported as unused.
      const expression = tmdlStripFence(body.join('\n'));
      if (measureName && expression) {
        fileMeasures.push({ name: measureName, expression, hidden, format_string: formatString, dynamic_format: dynamicFormat });
      }
    } else if (line.startsWith('calculationItem ') || line.startsWith('calculationItem\t')) {
      const [itemName, inlineExpr] = tmdlSplitDeclaration(line.substring(16));
      const { body: bodyLines } = tmdlCollectBody(
        lines, i + 1, _leadingTabDepth(rawLine), inlineExpr,
        (l) => l.startsWith('lineageTag') || l.startsWith('//') || /^annotation\s/.test(l),
      );
      // A `formatStringDefinition = ...` (or possibly multi-line) property sits
      // inline within the captured body — split there into expression vs format string.
      const fmtIdx = bodyLines.findIndex((l) => /^formatStringDefinition\s*[:=]/.test(l));
      let expression: string;
      let formatString: string | undefined;
      if (fmtIdx === -1) {
        expression = bodyLines.join('\n');
      } else {
        expression = bodyLines.slice(0, fmtIdx).join('\n');
        const fmtLines = bodyLines.slice(fmtIdx);
        const sep = fmtLines[0].includes('=') ? '=' : ':';
        fmtLines[0] = fmtLines[0].split(sep).slice(1).join(sep).trim();
        formatString = fmtLines.join('\n');
      }
      calcItems.push({
        name: itemName,
        expression: tmdlStripFence(expression),
        format_string: formatString,
      });
    }
  }

  // No `table` declaration: the file is skipped and reported, like the Python reader.
  if (!currentTable) return false;

  measures.push(...fileMeasures.map((m) => ({ ...m, table: currentTable })));
  calcCols.push(...fileCalcCols.map((c) => ({ ...c, table: currentTable })));
  if (partitionSource) {
    mSources.push({ table: currentTable, source: partitionSource });
    modelExprSources.push({ table: currentTable, text: partitionSource });
  }
  if (calcItems.length) {
    calcGroupEntries.push({ table: currentTable, items: calcItems });
  }

  tables.push({
    name: currentTable,
    hidden: tableHidden,
    is_date_table: looksLikeDateTableName(currentTable) || tableIsDate,
    column_count: columns.length,
    columns,
    measures_count: fileMeasures.length,
    calc_cols_count: fileCalcCols.length,
  });
  return true;
}

/** Each `relationship <id>` line starts a block; its `key: value` lines follow. */
function parseRelationshipsTmdl(content: string, relationships: RelationshipInfo[]) {
  const blocks: string[][] = [];
  for (const l of content.split(/\r\n|\r|\n/)) {
    const line = l.trim();
    if (tmdlKeyword(line, 'relationship') !== null) blocks.push([]);
    else if (blocks.length) blocks[blocks.length - 1].push(line);
  }
  for (const lines of blocks) {
    let fromTable = "", fromCol = "", toTable = "", toCol = "";
    let bidi = false;
    // TMDL defaults: many (from) to one (to), active. Mirrors tmdl_parser.parse_tmdl_relationships_text.
    let fromCard = 'many', toCard = 'one', active = true;

    for (const line of lines) {
      if (line.startsWith('fromColumn:')) {
        [fromTable, fromCol] = tmdlParseColRef(line.substring(11));
      } else if (line.startsWith('toColumn:')) {
        [toTable, toCol] = tmdlParseColRef(line.substring(9));
      } else if (line.includes('crossFilteringBehavior: bothDirections')) {
        bidi = true;
      } else if (line.startsWith('fromCardinality:')) {
        fromCard = line.substring(16).trim().toLowerCase();
      } else if (line.startsWith('toCardinality:')) {
        toCard = line.substring(14).trim().toLowerCase();
      } else if (/^isActive\s*:\s*false\s*$/i.test(line)) {
        active = false;
      }
    }
    const cardinality = fromCard === 'many' && toCard === 'many' ? 'manyToMany'
      : fromCard === 'one' && toCard === 'one' ? 'oneToOne' : 'manyToOne';

    if (fromTable && fromCol && toTable && toCol) {
      relationships.push({
        from_table: fromTable,
        from_column: fromCol,
        to_table: toTable,
        to_column: toCol,
        cardinality,
        cross_filter_direction: bidi ? 'both' : 'single',
        is_active: active,
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Report/visual parsing — legacy report.json and modern PBIR page.json/visual.json
// ---------------------------------------------------------------------------

/** Legacy format: a single report.json with `sections[].visualContainers[]`.
 * Mirrors PBIPReader._parse_single_visual_container: measure refs come from
 * prototypeQuery.Select[], projections{}, AND a full recursive AST walk of the
 * parsed visual config (objects.title/subTitle/referenceLabel/conditional
 * formatting/filters — not just a crude bracket-text scan). */
function processLegacyReportJson(
  files: DroppedFile[], pages: PageInfo[], visualMeasureRefs: Set<string>, unreadFiles: string[], reportRef: ReportRefSink,
  columnRefs: ColumnRefIndex
) {
  for (const file of files) {
    // PBIR's definition/report.json is report-level config, not the legacy page list:
    // pbiscan reads pages only from <Report>/report.json (PBIPReader._parse_pages).
    // Its measure references are still collected below; only the page list skips it.
    const listsPages = !/(^|\/)definition\/report\.json$/i.test(file.path.replace(/\\/g, '/'));
    try {
      const data = JSON.parse(file.content);
      if (!data.sections || !Array.isArray(data.sections)) continue;

      const existingNames = new Set(pages.map((p) => p.name));
      for (const s of data.sections) {
        if (existingNames.has(s.name)) continue;
        existingNames.add(s.name);

        let slicerCount = 0;
        const containers = Array.isArray(s.visualContainers) ? s.visualContainers : [];
        const visuals: VisualInfo[] = [];
        for (const vc of containers) {
          const configStr = vc.config || "{}";
          let config: any = {};
          if (typeof configStr === 'string') {
            try {
              config = JSON.parse(configStr);
            } catch {
              config = {};
            }
          } else {
            config = configStr;
          }

          const singleVisual = config.singleVisual || {};
          const visualType = (singleVisual.visualType || '').toLowerCase();
          if (visualType === 'slicer') slicerCount++;

          const pq = singleVisual.prototypeQuery || {};
          const ownMeasures = new Set<string>();
          const ownFields = new Set<string>();
          const ownTables = new Set<string>();
          for (const src of Array.isArray(pq.From) ? pq.From : []) {
            if (src && typeof src.Entity === 'string' && src.Entity) ownTables.add(src.Entity);
          }
          // Select items that are definitely not measures (columns, aggregations, hierarchy levels).
          const nonMeasureNames = new Set<string>();
          for (const selectItem of pq.Select || []) {
            if (typeof selectItem?.Name === 'string' && selectItem.Name && !selectItem.Measure) {
              nonMeasureNames.add(selectItem.Name);
            }
            if (typeof selectItem?.Name === 'string' && selectItem.Name) {
              ownFields.add(selectItem.Name.includes('.') ? selectItem.Name.split('.').slice(1).join('.') : selectItem.Name);
            }
            if (selectItem.Measure) {
              const prop = selectItem.Measure.Property;
              if (prop) { visualMeasureRefs.add(prop); ownMeasures.add(prop); }
            }
          }

          const projections = singleVisual.projections || {};
          if (projections && typeof projections === 'object') {
            for (const items of Object.values(projections)) {
              if (Array.isArray(items)) {
                for (const item of items as any[]) {
                  const qref = item?.queryRef;
                  if (qref) {
                    const clean = qref.includes('.') ? qref.split('.').slice(1).join('.') : qref;
                    if (!nonMeasureNames.has(qref)) {
                      visualMeasureRefs.add(clean);
                      ownMeasures.add(clean);
                    }
                    ownFields.add(clean);
                  }
                }
              }
            }
          }

          for (const m of extractMeasureNamesFromExprTree([config, decodeJsonField(vc.filters)])) {
            visualMeasureRefs.add(m); ownMeasures.add(m); ownFields.add(m);
          }
          const info: VisualInfo = {
            visual_type: singleVisual.visualType || 'unknown',
            x: numOr0(vc.x), y: numOr0(vc.y), width: numOr0(vc.width), height: numOr0(vc.height),
            measure_refs: [...ownMeasures].sort(),
            fields_used: [...ownFields].sort(),
            table_refs: [...ownTables].sort(),
            is_slicer: visualType === 'slicer',
            hidden: !!vc.hidden,
          };
          visuals.push(info);
          columnRefs.visuals.set(info, extractColumnRefs([config, decodeJsonField(vc.filters)]));
        }

        // Page-level filters and config are stringified JSON in report.json
        const pageJson = [decodeJsonField(s.filters), decodeJsonField(s.config)];
        for (const m of extractMeasureNamesFromExprTree(pageJson)) {
          visualMeasureRefs.add(m);
          reportRef(m, 'visual_filter', `${s.displayName || s.name}.filters`);
        }

        if (!listsPages) continue;
        const visibility = typeof s.visibility === 'number' ? s.visibility : 0;
        const pageInfo: PageInfo = {
          name: s.name || `Section_${pages.length + 1}`,
          display_name: s.displayName || `Page ${pages.length + 1}`,
          is_hidden: visibility !== 0,
          visual_count: containers.length,
          slicer_count: slicerCount,
          ...canvasSize(s),
          visuals,
        };
        pages.push(pageInfo);
        columnRefs.pages.set(pageInfo, extractColumnRefs(pageJson));
      }
    } catch {
      // Non-JSON or malformed report.json — skip, and report it.
      unreadFiles.push(file.path);
    }
  }
}

/** Every SourceRef.Entity (model table name) in a JSON subtree. Mirrors raw.extract_entity_names. */
function extractEntityNames(node: any, out: Set<string> = new Set()): Set<string> {
  if (Array.isArray(node)) {
    for (const item of node) extractEntityNames(item, out);
  } else if (node && typeof node === 'object') {
    const ref = node.SourceRef;
    if (ref && typeof ref === 'object' && typeof ref.Entity === 'string' && ref.Entity) out.add(ref.Entity);
    for (const v of Object.values(node)) extractEntityNames(v, out);
  }
  return out;
}

/** Page canvas size with the 1280 x 720 default. Mirrors pbir_parser.canvas_size. */
function canvasSize(page: any): { width: number; height: number } {
  const num = (v: any, d: number) => (typeof v === 'number' && v > 0 ? v : d);
  return { width: num(page?.width, 1280), height: num(page?.height, 720) };
}

const numOr0 = (v: any): number => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
};

/** Legacy report.json stores filters/config as JSON strings; decode them (or pass through). */
function decodeJsonField(value: any): any {
  if (typeof value === 'string') {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value;
}

interface ExtensionMeasure {
  table: string;
  name: string;
  expression: string;
}

/** Flatten `[{entities: [{name, measures: [{name, expression}]}]}]` into report-level measures. */
function collectExtensionMeasures(modelExtensions: any): ExtensionMeasure[] {
  const out: ExtensionMeasure[] = [];
  if (!Array.isArray(modelExtensions)) return out;
  for (const ext of modelExtensions) {
    for (const entity of (ext && Array.isArray(ext.entities)) ? ext.entities : []) {
      for (const m of (entity && Array.isArray(entity.measures)) ? entity.measures : []) {
        if (m && m.name) {
          out.push({
            table: String(entity.name || ''),
            name: String(m.name),
            expression: Array.isArray(m.expression) ? m.expression.join('\n') : String(m.expression || ''),
          });
        }
      }
    }
  }
  return out;
}

/** Report-wide references: report-level filters/config (legacy and PBIR report.json),
 * PBIR bookmarks, and model measures used inside report-level ("thin report") measures. */
function processReportLevelReferences(
  reportFiles: DroppedFile[],
  reportLevelFiles: DroppedFile[],
  knownMeasureNames: Set<string>,
  visualMeasureRefs: Set<string>,
  unreadFiles: string[],
  reportRef: ReportRefSink,
  extensionNames: Set<string>
) {
  const extensionMeasures: ExtensionMeasure[] = [];
  const reportLevel = (m: string) => { visualMeasureRefs.add(m); reportRef(m, 'report_filter', 'report'); };

  for (const file of reportFiles) {
    try {
      const data = JSON.parse(file.content);
      if (Array.isArray(data.sections)) {
        // Legacy report.json: stringified report-level filters + config (with modelExtensions)
        const config = decodeJsonField(data.config);
        for (const m of extractMeasureNamesFromExprTree([decodeJsonField(data.filters), config])) reportLevel(m);
        if (config && typeof config === 'object') extensionMeasures.push(...collectExtensionMeasures(config.modelExtensions));
      } else {
        // PBIR definition/report.json
        for (const m of extractMeasureNamesFromExprTree(data)) reportLevel(m);
      }
    } catch {
      // Malformed report.json — report it once even if the page pass already did.
      if (!unreadFiles.includes(file.path)) unreadFiles.push(file.path);
    }
  }

  for (const file of reportLevelFiles) {
    try {
      const data = JSON.parse(file.content);
      if (file.path.toLowerCase().endsWith('reportextensions.json')) {
        extensionMeasures.push(...collectExtensionMeasures([data]));
      } else {
        for (const m of extractMeasureNamesFromExprTree(data)) reportLevel(m);
      }
    } catch {
      // Malformed bookmark / reportExtensions.json — skip, and report it.
      unreadFiles.push(file.path);
    }
  }

  for (const ext of extensionMeasures) extensionNames.add(ext.name);
  const measureLookup = new Map([...knownMeasureNames].map((n) => [n.toLowerCase(), n]));
  for (const ext of extensionMeasures) {
    for (const name of bracketNames(ext.expression)) {
      const target = measureLookup.get(name.trim().toLowerCase());
      if (target) {
        visualMeasureRefs.add(target);
        reportRef(target, 'report_extension_measure', `${ext.table}[${ext.name}]`);
      }
    }
  }
}

/** Modern PBIR format: page.json (page metadata) and visual.json (one file per
 * visual, under pages/<pageId>/visuals/<visualId>/visual.json) are separate
 * files, so visuals can't be attributed to a page until all files are seen. */
function processModernPbirPages(
  pageFiles: DroppedFile[],
  visualFiles: DroppedFile[],
  pages: PageInfo[],
  visualMeasureRefs: Set<string>,
  unreadFiles: string[],
  reportRef: ReportRefSink,
  columnRefs: ColumnRefIndex
) {
  if (!pageFiles.length && !visualFiles.length) return;

  const pageIdFromPath = (path: string): string => {
    const segments = path.replace(/\\/g, '/').split('/');
    const idx = segments.findIndex((s) => s.toLowerCase() === 'pages');
    if (idx !== -1 && idx + 1 < segments.length) return segments[idx + 1];
    // Fallback: parent directory name.
    return segments[segments.length - 2] || 'UnknownPage';
  };

  interface PageAgg {
    displayName: string;
    isHidden: boolean;
    visualCount: number;
    slicerCount: number;
    width: number;
    height: number;
    visuals: VisualInfo[];
    filterColumns: ColumnRef[];
  }
  const pageMap = new Map<string, PageAgg>();

  for (const file of pageFiles) {
    const pageId = pageIdFromPath(file.path);
    try {
      const data = JSON.parse(file.content);
      // page.json filterConfig (page-level filter pane) and any other bindings
      for (const m of extractMeasureNamesFromExprTree(data)) {
        visualMeasureRefs.add(m);
        reportRef(m, 'visual_filter', `${data.displayName || pageId}.filters`);
      }
      // PBIR visibility is "AlwaysVisible" / "HiddenInViewMode" (mirrors pbir_parser.page_visibility)
      const hidden = data.visibility === 'HiddenInViewMode'
        || (typeof data.visibility === 'number' && data.visibility !== 0);
      pageMap.set(pageId, {
        displayName: data.displayName || pageId,
        isHidden: hidden,
        visualCount: 0,
        slicerCount: 0,
        ...canvasSize(data),
        visuals: [],
        filterColumns: extractColumnRefs(data),
      });
    } catch {
      unreadFiles.push(file.path);
      pageMap.set(pageId, { displayName: pageId, isHidden: false, visualCount: 0, slicerCount: 0, width: 1280, height: 720, visuals: [], filterColumns: [] });
    }
  }

  for (const file of visualFiles) {
    const pageId = pageIdFromPath(file.path);
    let agg = pageMap.get(pageId);
    if (!agg) {
      agg = { displayName: pageId, isHidden: false, visualCount: 0, slicerCount: 0, width: 1280, height: 720, visuals: [], filterColumns: [] };
      pageMap.set(pageId, agg);
    }
    agg.visualCount++;

    try {
      const raw = JSON.parse(file.content);
      const visualNode = raw.visual || {};
      const visualType = (visualNode.visualType || '').toLowerCase();
      if (visualType === 'slicer') agg.slicerCount++;

      // queryState projections (mirrors PBIPReader._extract_measure_refs_from_pbir_query)
      const ownMeasures = new Set<string>();
      const queryState = visualNode.query?.queryState || {};
      for (const bucket of Object.values(queryState)) {
        const projections = (bucket as any)?.projections;
        if (Array.isArray(projections)) {
          for (const proj of projections) {
            const prop = proj?.field?.Measure?.Property;
            if (prop) { visualMeasureRefs.add(prop); ownMeasures.add(prop); }
          }
        }
      }

      // Full recursive AST walk (objects.referenceLabel/title/subTitle/conditional
      // formatting/filters, etc.) — mirrors PBIPReader._extract_measure_names_from_expr_tree.
      for (const m of extractMeasureNamesFromExprTree(raw)) { visualMeasureRefs.add(m); ownMeasures.add(m); }

      const pos = raw.position || {};
      const info: VisualInfo = {
        visual_type: visualNode.visualType || 'unknown',
        x: numOr0(pos.x), y: numOr0(pos.y), width: numOr0(pos.width), height: numOr0(pos.height),
        measure_refs: [...ownMeasures].sort(),
        fields_used: [...ownMeasures].sort(),
        table_refs: [...extractEntityNames(visualNode.query || {})].sort(),
        is_slicer: visualType === 'slicer',
        hidden: !!(raw.isHidden ?? raw.hidden), // PBIR visualContainer: "isHidden": true
      };
      agg.visuals.push(info);
      columnRefs.visuals.set(info, extractColumnRefs(raw));
    } catch {
      // Malformed visual.json — counted above; its measure refs are unknown.
      unreadFiles.push(file.path);
    }
  }

  const existingNames = new Set(pages.map((p) => p.name));
  for (const [pageId, agg] of pageMap.entries()) {
    if (existingNames.has(pageId)) continue;
    const pageInfo: PageInfo = {
      name: pageId,
      display_name: agg.displayName,
      is_hidden: agg.isHidden,
      visual_count: agg.visualCount,
      slicer_count: agg.slicerCount,
      width: agg.width,
      height: agg.height,
      visuals: agg.visuals,
    };
    pages.push(pageInfo);
    columnRefs.pages.set(pageInfo, agg.filterColumns);
  }
}

// Mirror RULE_CATALOG in pbiscan/rules/catalog.py; the parity test fails if they drift apart.
type RuleMeta = Pick<AuditFinding, 'category' | 'severity' | 'confidence'>;
export const RULE_CATALOG: Record<string, RuleMeta> = {
  MODEL_BIDIRECTIONAL: { category: 'model', severity: 'WARNING', confidence: 100 },
  MODEL_MANY_TO_MANY: { category: 'model', severity: 'WARNING', confidence: 100 },
  MODEL_NO_DATE_TABLE: { category: 'model', severity: 'WARNING', confidence: 70 },
  MODEL_HIGH_CARDINALITY: { category: 'model', severity: 'ADVISORY', confidence: 87 },
  MODEL_FACT_TO_FACT: { category: 'model', severity: 'ADVISORY', confidence: 60 },
  M_HARDCODED_DATA_SOURCE: { category: 'model', severity: 'HIGH', confidence: 95 },
  MODEL_AUTO_DATETIME_BLOAT: { category: 'model', severity: 'MEDIUM', confidence: 100 },
  M_LOCAL_OR_NETWORK_SOURCE: { category: 'model', severity: 'ADVISORY', confidence: 70 },
  DAX_SUSPICIOUS_PATTERN: { category: 'dax', severity: 'ADVISORY', confidence: 65 },
  DAX_EXCESSIVE_CALC_COLUMNS: { category: 'dax', severity: 'MEDIUM', confidence: 100 },
  DAX_DUPLICATE_MEASURE: { category: 'dax', severity: 'MEDIUM', confidence: 90 },
  DAX_UNUSED_MEASURE: { category: 'dax', severity: 'ADVISORY', confidence: 95 },
  DAX_IFERROR_USAGE: { category: 'dax', severity: 'ADVISORY', confidence: 90 },
  DAX_DIVISION_OPERATOR: { category: 'dax', severity: 'ADVISORY', confidence: 70 },
  DAX_DEEP_NESTED_IF: { category: 'dax', severity: 'ADVISORY', confidence: 75 },
  MODEL_ONE_TO_ONE_RELATIONSHIP: { category: 'model', severity: 'ADVISORY', confidence: 65 },
  REPORT_EMPTY_PAGE: { category: 'report', severity: 'ADVISORY', confidence: 85 },
  MODEL_UNUSED_INACTIVE_RELATIONSHIP: { category: 'model', severity: 'ADVISORY', confidence: 75 },
  DAX_SUMMARIZE_EXPRESSION_COLUMNS: { category: 'dax', severity: 'ADVISORY', confidence: 80 },
  DAX_HASONEVALUE_VALUES: { category: 'dax', severity: 'ADVISORY', confidence: 75 },
  DAX_MISSING_FORMAT_STRING: { category: 'dax', severity: 'ADVISORY', confidence: 60 },
  REPORT_VISUAL_BLOAT: { category: 'report', severity: 'MEDIUM', confidence: 100 },
  REPORT_SLICER_BLOAT: { category: 'report', severity: 'MEDIUM', confidence: 100 },
  REPORT_MISSING_MEASURE: { category: 'report', severity: 'MEDIUM', confidence: 90 },
  REPORT_MISSING_COLUMN: { category: 'report', severity: 'MEDIUM', confidence: 85 },
};

function ruleMeta(ruleId: string): RuleMeta & { rule_id: string } {
  return { rule_id: ruleId, ...RULE_CATALOG[ruleId] };
}

// Mirror DEFAULT_CONFIG in pbiscan/service.py (and rules.config.json);
// tests/unit/test_client_scanner_parity.py fails if they drift apart.
export const SEVERITY_DEDUCTIONS: Record<AuditFinding['severity'], number> = {
  CRITICAL: 15,
  HIGH: 10,
  MEDIUM: 5,
  WARNING: 3,
  ADVISORY: 1,
  LOW: 2,
};
export const CATEGORY_WEIGHTS = { model: 0.35, dax: 0.25, report: 0.2 } as const;

/** Python's round(x, 1): ties go to the even digit. toFixed() rounds ties up.
 * A double can only sit exactly on a tie at .x25 or .x75 — exactly when x * 4
 * (an exact operation) is an odd integer. */
function roundHalfEven1(x: number): number {
  const quarters = x * 4;
  if (Number.isInteger(quarters) && quarters % 2 !== 0) {
    const lower = Math.floor(x * 10);
    return (lower % 2 === 0 ? lower : lower + 1) / 10;
  }
  return Number(x.toFixed(1));
}

/** Same float operations, in the same order, as score_overall() in
 * pbiscan/engine/scoring.py, so both engines produce identical scores. */
export function overallScore(modelScore: number, daxScore: number, reportScore: number): number {
  const w = CATEGORY_WEIGHTS;
  const totalWeight = 0 + w.model + w.dax + w.report;
  const weightedSum =
    0 + modelScore * (w.model / totalWeight) + daxScore * (w.dax / totalWeight) + reportScore * (w.report / totalWeight);
  return roundHalfEven1(weightedSum);
}

function calculateClientScores(findings: AuditFinding[]): ScoreData {
  let modelDeductions = 0;
  let daxDeductions = 0;
  let reportDeductions = 0;

  for (const f of findings) {
    if (f.suppressed) continue;
    const ded = SEVERITY_DEDUCTIONS[f.severity] ?? 5;
    if (f.category === 'model') modelDeductions += ded;
    else if (f.category === 'dax') daxDeductions += ded;
    else if (f.category === 'report') reportDeductions += ded;
  }

  const modelScore = Math.max(0, 100 - modelDeductions);
  const daxScore = Math.max(0, 100 - daxDeductions);
  const reportScore = Math.max(0, 100 - reportDeductions);

  const overall = overallScore(modelScore, daxScore, reportScore);

  return {
    overall,
    category_scores: {
      model: modelScore,
      dax: daxScore,
      report: reportScore,
    },
  };
}
