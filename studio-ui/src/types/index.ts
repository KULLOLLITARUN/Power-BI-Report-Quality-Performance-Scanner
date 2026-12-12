export interface ColumnInfo {
  name: string;
  data_type: string;
  is_unique: boolean;
  in_relationship: boolean;
  hidden: boolean;
}

export interface TableInfo {
  name: string;
  hidden: boolean;
  is_date_table: boolean;
  column_count: number;
  columns: ColumnInfo[];
  measures_count: number;
  calc_cols_count: number;
}

export interface RelationshipInfo {
  from_table: string;
  from_column: string;
  to_table: string;
  to_column: string;
  cardinality: string; // "manyToOne", "oneToMany", "oneToOne", "manyToMany"
  cross_filter_direction: string; // "single", "both", "oneDirection", "bothDirections"
  is_active: boolean;
}

export interface MeasureInfo {
  name: string;
  table: string;
  expression: string;
  hidden: boolean;
  /** The measure's formatString, "" when none is set. */
  format_string?: string;
  /** True when the measure has a formatStringDefinition (a DAX-driven format). */
  dynamic_format?: boolean;
}

export interface CalculatedColumnInfo {
  name: string;
  table: string;
  expression: string;
  data_type: string;
}

export interface VisualInfo {
  visual_type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  measure_refs: string[];
  fields_used: string[];
  /** Model tables the visual's query reads (display only; no rule uses it). */
  table_refs: string[];
  is_slicer: boolean;
  hidden: boolean;
}

export interface PageInfo {
  name: string;
  display_name: string;
  is_hidden: boolean;
  visual_count: number;
  slicer_count: number;
  /** Canvas size in report units (Power BI default 1280 x 720). Absent in older scan JSON. */
  width?: number;
  height?: number;
  visuals?: VisualInfo[];
}

export interface AuditFinding {
  rule_id: string;
  category: 'model' | 'dax' | 'report';
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'WARNING' | 'ADVISORY' | 'LOW';
  title: string;
  issue: string;
  evidence: string;
  impact: string;
  recommendation: string;
  confidence: number;
  location?: string;
  suppressed?: boolean;
  suppression_reason?: string;
}

export interface ScoreData {
  overall: number;
  category_scores: {
    model: number;
    dax: number;
    report: number;
  };
}

export type ReferenceSourceType =
  | 'visual_projection'
  | 'visual_filter'
  | 'visual_property'
  | 'calc_item_dax'
  | 'calc_item_predicate'
  | 'field_parameter'
  | 'field_parameter_grouped'
  | 'rls_table_permission'
  | 'report_filter'
  | 'report_extension_measure'
  | 'model_expression';

/** One semantic reference, as pbiscan.service.semantic_reference_to_dict writes it. */
export interface SemanticReferenceInfo {
  target_name: string;
  target_table: string | null;
  target_type: 'measure' | 'column' | 'table' | 'unresolved';
  source_type: ReferenceSourceType;
  source_object: string;
  source_file: string;
  source_expression: string | null;
  activates_root: boolean;
}

export interface DaxGraphNode {
  name: string;
  table: string;
  kind: string;
  expression: string;
  references: string[];
  referenced_by: string[];
}

export interface ScanResult {
  report_name: string;
  source_path: string;
  scores: ScoreData;
  findings: AuditFinding[];
  tables: TableInfo[];
  relationships: RelationshipInfo[];
  measures: MeasureInfo[];
  calculated_columns: CalculatedColumnInfo[];
  pages: PageInfo[];
  warnings: string[];
  scanner_version?: string;
  /** Every place a measure (or column) is used outside DAX: visuals, filters, bookmarks,
   * calculation groups, field parameters, RLS. Absent in older scan JSON. */
  semantic_references?: {
    total_count: number;
    /** Measures DAX_UNUSED_MEASURE treats as used directly; anything they reference is used too. */
    active_roots: string[];
    references: SemanticReferenceInfo[];
  };
  /** Measure and calculated-column dependency graph. Absent in older scan JSON. */
  dax_graph?: {
    nodes: DaxGraphNode[];
    edges: { source: string; target: string }[];
    has_cycles: boolean;
    cycles?: string[][];
  };
  summary: {
    total_findings: number;
    table_count: number;
    relationship_count: number;
    measure_count: number;
    page_count: number;
  };
}

export interface BrowseResult {
  current_path: string;
  parent_path: string | null;
  directories: { name: string; path: string }[];
  pbip_projects: { name: string; path: string }[];
}

export interface FindingTransition {
  state: 'NEW' | 'RESOLVED' | 'PERSISTENT' | 'MODIFIED';
  finding_id: string;
  rule_id: string;
  category: string;
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'WARNING' | 'ADVISORY' | 'LOW';
  baseline_severity?: string | null;
  title: string;
  location?: string | null;
  evidence: string;
}

export interface ScoreDrift {
  baseline_score: number;
  current_score: number;
  overall_delta: number;
  direction: 'IMPROVED' | 'DEGRADED' | 'UNCHANGED';
  category_deltas: Record<string, number>;
  baseline_categories: Record<string, number>;
  current_categories: Record<string, number>;
}

export interface QualityGateVerdict {
  passed: boolean;
  reasons: string[];
}

export interface QualityGatePolicy {
  fail_on_regression?: boolean;
  max_score_drop?: number | null;
  fail_on_new?: string | null;
  fail_on_category_regression?: string | null;
}

export interface DiffCounts {
  baseline_total: number;
  current_total: number;
  new: number;
  resolved: number;
  persistent: number;
  modified: number;
}

export interface DiffResult {
  baseline_name: string;
  current_name: string;
  score_drift: ScoreDrift;
  transitions: FindingTransition[];
  counts: DiffCounts;
  quality_gate: QualityGateVerdict;
  policy: QualityGatePolicy;
}

