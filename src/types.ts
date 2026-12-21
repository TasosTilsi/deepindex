// Shared types.

export interface File {
  id: number;
  path: string;
  hash: string;
  mtime: number;
  size: number;
  language: string | null;
  parsedAt: number | null;
}

export type SymbolKind =
  | 'function'
  | 'class'
  | 'interface'
  | 'type'
  | 'const'
  | 'let'
  | 'enum'
  | 'method';

export interface Symbol {
  id: number;
  fileId: number;
  name: string;
  kind: SymbolKind;
  startLine: number;
  endLine: number;
  exported: boolean;
}

export interface Import {
  id: number;
  fileId: number;
  source: string;
  resolvedFileId: number | null;
  resolved: boolean;
}

export type EdgeKind = 'imports' | 'calls' | 'extends';

export interface Edge {
  id: number;
  fromSymbolId: number;
  toSymbolId: number;
  kind: EdgeKind;
}

export interface Fingerprint {
  hash: string;
  version: number;
  confidence: number;
  size: number;
  updatedAt: string;
}

export interface FingerprintSignals {
  hashStable?: boolean;        // default true
  importsResolved?: number;   // 0-1
  testsPass?: number;         // 0-1
}

export interface CacheStats {
  totalSize: number;
  entryCount: number;
  oldestAccess: number;
  capacityBytes: number;
}

// Phase 2: health signals
export interface HealthIssue {
  type: string;
  message: string;
  location?: string;
}

export interface HealthDims {
  freshness: number;
  consistency: number;
  coverage: number;
  confidence: number;
}

/** Issues sharing a type and message, counted over the full set (issue #9). */
export interface IssueGroup {
  type: string;
  message: string;
  count: number;
}

export interface HealthReport {
  score: number;
  dimensions: HealthDims;
  /** The requested page of issues — see issuesTotal / issuesTruncated. */
  issues: HealthIssue[];
  /** How many issues exist in total, regardless of the returned page. */
  issuesTotal: number;
  /** How many issues the page left out; 0 when the page holds them all. */
  issuesTruncated: number;
  /** Most frequent issue groups over the FULL set, for consumers that cannot page. */
  issueSummary: IssueGroup[];
}

export interface HealthConfig {
  repairBelow: number;
}

// Phase 2: retrieval
export interface RetrieveSymbol {
  /** Symbol id; additive, for consumers that need identity. */
  id?: number;
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  exported: boolean;
}

export interface RetrieveHit {
  path: string;
  score: number;
  symbols: RetrieveSymbol[];
  summary: string;
  /** `symbol_refs` rows located in this file (all occurrence kinds). `retrieve` always sets it. */
  usageCount?: number;
  /** Resolved `symbol_refs` rows targeting symbols declared in this file. `retrieve` always sets it. */
  callerCount?: number;
}

// Phase 2: repair
export interface RepairStageResult {
  ok: boolean;
  actions: string[];
}

export interface RepairCost {
  prompt: number;
  completion: number;
}

// ---------------------------------------------------------------------------
// v0.4.0: reference graph, code intelligence, history and explain contracts.
// These are the shared shapes every surface (CLI, MCP, dashboard) uses; the
// storage counterpart is schema v8–v10 (`symbol_refs`/`symbol_fingerprints` are
// v8 tables; v10 adds the symbol span columns).

/** Occurrence kinds stored in `symbol_refs.kind`, as a runtime tuple for validators. */
export const REFERENCE_KINDS = [
  'call',
  'reference',
  'type',
  'extends',
  'implements',
  'new',
  'jsx',
  'decorator',
] as const;

export type ReferenceKind = (typeof REFERENCE_KINDS)[number];

/** Resolution outcome stored in `symbol_refs.confidence`. */
export type ResolutionConfidence = 'exact' | 'heuristic' | 'unresolved';

/** A paged result: `total` counts all matches and `items` is the requested page.
 *  `omitted` counts every matching row not on this page — including rows before
 *  `offset` — so it is `total - items.length`, not `total - offset - items.length`. */
export interface Page<T> {
  total: number;
  items: T[];
  omitted: number;
}

/** A symbol definition with the file path attached. */
export interface SymbolDef {
  id: number;
  name: string;
  kind: string;
  path: string;
  /** 0-based tree-sitter start row. */
  startLine: number;
  /** 0-based tree-sitter end row (inclusive). */
  endLine: number;
  /** 0-based tree-sitter start column. Optional for additive compatibility; stored rows
   *  always populate it, while hand-built literals may omit it (treated as 0). */
  startCol?: number;
  /** 0-based tree-sitter end column (exclusive on `endLine`). Optional, like `startCol`. */
  endCol?: number;
  exported: boolean;
  docstring?: string;
}

/** One resolved (or unresolved) usage occurrence of a symbol. */
export interface UsageHit {
  path: string;
  /** 1-based line number. */
  line: number;
  col: number;
  kind: ReferenceKind;
  enclosing?: SymbolDef;
  receiver?: string;
  confidence: ResolutionConfidence;
  /** Line-anchored context lines (`<n>: <text>`) when `explain` is asked for snippets. */
  snippet?: string[];
}

/** One caller/callee edge reached through the call graph. */
export interface CallHit {
  symbol: SymbolDef;
  /** File containing the call occurrence (the caller's file for callers). */
  callSitePath: string;
  /** 1-based call-site line. */
  line: number;
  confidence: ResolutionConfidence;
  via: 'call' | 'extends' | 'implements';
}

/** Definitions, usages, callers and callees for one symbol target. */
export interface SymbolContext {
  symbol: SymbolDef;
  /** At most 200 same-name definitions, ordered by path then id. */
  definitions: SymbolDef[];
  /** Total same-name definitions before the 200 cap. */
  definitionsTotal?: number;
  usages: Page<UsageHit>;
  callers: Page<CallHit>;
  callees: Page<CallHit>;
}

/** Shared target grammar for every symbol-facing surface. */
export type TargetResolution =
  | { kind: 'symbol'; symbol: SymbolDef }
  | { kind: 'ambiguous'; candidates: SymbolDef[] }
  | { kind: 'not-found' };

/** Blast-radius report for a symbol. */
export interface ImpactReport {
  symbol: SymbolDef;
  /** At most 200 direct callers, one per caller symbol, in path/line order. */
  directCallers: CallHit[];
  /** Total direct callers before the 200 cap. */
  directCallersTotal?: number;
  transitiveCallers: {
    /** True distinct caller count reached within the depth cap. */
    total: number;
    /** At most 200 symbols across all depths; empty depth buckets are dropped. */
    byDepth: { depth: number; symbols: SymbolDef[] }[];
    /** Symbols dropped from `byDepth` by the 200 cap. */
    omitted?: number;
  };
  /** At most 200 affected files, ordered by path. */
  affectedFiles: { path: string; reason: 'caller' | 'importer' }[];
  /** Total affected files before the 200 cap. */
  affectedFilesTotal?: number;
  /** At most 200 affected tests, ordered by path. */
  affectedTests: { path: string; reason: string }[];
  /** Total affected tests before the 200 cap. */
  affectedTestsTotal?: number;
  exportedSurface: boolean;
  crossModule: boolean;
  breakingChange: 'likely' | 'possible' | 'unlikely';
  confidence: ResolutionConfidence;
}

/** One test file relevant to a symbol (convention or import/call reachability). */
export interface TestHit {
  path: string;
  reason: string;
}

/** One dead-code finding: the affected symbols and why they are considered dead. */
export interface DeadSymbol {
  symbols: SymbolDef[];
  reason: string;
}

/** One import/call cycle, canonicalised by sorted path. */
export interface CycleReport {
  files: string[];
  kind: 'import' | 'call';
}

/** A ranked complexity/risk hotspot. */
export interface Hotspot {
  symbol: SymbolDef;
  score: number;
  fanIn: number;
  complexity: number;
  churn: number;
}

/** File dependency edges, entry points and per-module rollups. */
export interface ArchitectureReport {
  files: { path: string; imports: string[] }[];
  entryPoints: SymbolDef[];
  modules: { name: string; files: number; outgoing: number; incoming: number }[];
}

/** A file that changes together with the queried file. */
export interface CoChangeHit {
  path: string;
  count: number;
  support: number;
}

/** A symbol whose fingerprint is similar to the queried one. */
export interface SimilarSymbol {
  symbol: SymbolDef;
  similarity: number;
}

/** A git-history entity rendered compactly for history/explain output. */
export interface EntitySummary {
  id: string;
  type: string;
  name: string;
}

/** One commit that touched a symbol's file (or span, when exact). */
export interface SymbolCommit {
  sha: string;
  message: string;
  author: string;
  date: string;
  change: 'introduced' | 'modified' | 'renamed' | 'reverted' | 'deleted';
  insertions?: number;
  deletions?: number;
  entities: { id: string; type: string; name: string }[];
  confidence: 'exact' | 'file-level';
}

/** Symbol timeline plus linked decisions/bugs/patterns/requirements. */
export interface SymbolHistory {
  symbol: SymbolDef;
  commits: SymbolCommit[];
  authors: { name: string; commits: number }[];
  firstSeen: string | null;
  lastChanged: string | null;
  related: {
    decisions: EntitySummary[];
    bugs: EntitySummary[];
    patterns: EntitySummary[];
    requirements: string[];
  };
}

/** Options for the composite `explain` query. */
export interface ExplainOptions {
  budgetTokens?: number;
  history?: boolean;
  depth?: number;
  includeSnippets?: boolean;
}

/** The single-call answer to "what is this symbol and why does it matter?". */
export interface ExplainResult {
  target: SymbolDef;
  definitions: SymbolDef[];
  /** Total same-name definitions before the 200 cap. */
  definitionsTotal?: number;
  usages: SymbolContext['usages'] & { omitted: number };
  callers: SymbolContext['callers'] & { omitted: number };
  callees: SymbolContext['callees'] & { omitted: number };
  impact: ImpactReport;
  history?: SymbolHistory;
  dataflow: { tables: string[]; queries: number };
  requirements: string[];
  risk: { level: 'low' | 'medium' | 'high'; reasons: string[] };
  confidence: ResolutionConfidence;
  budget: {
    usedTokens: number;
    truncated: boolean;
    /** Items cut per section by the budget; absent when nothing was cut. */
    dropped?: Record<string, number>;
  };
}

/** One extracted entity inside a commit (dashboard episode view). */
export interface CommitEntity {
  id: string;
  name: string;
  type: string;
}

/** One commit with its extracted entities (dashboard episode view). */
export interface CommitEntry {
  sha: string;
  message: string;
  author: string;
  author_date: string;
  insertions: number;
  deletions: number;
  commit_type: string;
  entityCount: number;
  entities: CommitEntity[];
}

// --- 0.4.0 task-scoped recall surface ---

/** What one `recall` call searched, how sure it is, and what it cost. */
export interface RecallCoverage {
  files: number;
  symbols: number;
  decisions: number;
  bugs: number;
  patterns: number;
  requirements: number;
  confidence: ResolutionConfidence;
  /** Approximate token cost of the response, excluding this field itself. */
  usedTokens: number;
  /** Items cut per section by the budget; absent when nothing was cut. */
  dropped?: Record<string, number>;
}

/** One matched declaration, with the signature line read from source. */
export interface RecallSymbol {
  id: number;
  name: string;
  kind: string;
  path: string;
  /** 0-based first row. */
  startLine: number;
  /** 0-based last row, inclusive. */
  endLine: number;
  /** First source line of the declaration, trimmed and capped. */
  signature: string;
}

/** Verbatim line-numbered slices for the matched symbols of one file. */
export interface RecallSourceGroup {
  path: string;
  /** `<line>: <text>` entries, 1-based, ascending, spans merged. */
  lines: string[];
}

/** One call path between two matched symbols. */
export interface RecallCallPath {
  from: string;
  to: string;
  /** Symbol names along the path, endpoints included. */
  nodes: string[];
}

/** Blast radius and affected tests for the symbols the task names. */
export interface RecallPaths {
  callPaths: RecallCallPath[];
  impact: Array<{
    symbol: string;
    affectedFiles: string[];
    affectedTests: string[];
    breakingChange: string;
  }>;
  tests: Array<{ symbol: string; paths: string[] }>;
}

/** One knowledge entity tied to the matched symbols. */
export interface RecallKnowledgeItem {
  id: string;
  type: string;
  name: string;
  /** One line of content. */
  summary: string;
  related: Array<{ id: string; type: string; name: string; relationship: string }>;
}

/** The single-call answer to "what do I need for this task?". */
export interface RecallResult {
  coverage: RecallCoverage;
  symbols?: RecallSymbol[];
  source?: RecallSourceGroup[];
  paths?: RecallPaths;
  knowledge?: RecallKnowledgeItem[];
  /** Only when confidence is `unresolved`: what was searched and what to do next. */
  fallback?: string;
}
