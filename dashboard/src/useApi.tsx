import { useEffect, useState } from 'react';
import { withProject } from './util';

// ---------------------------------------------------------------------------
// v0.4.0 code-intelligence contracts (mirror src/types.ts). Read-only.
// ---------------------------------------------------------------------------

export type ReferenceKind =
  | 'call'
  | 'reference'
  | 'type'
  | 'extends'
  | 'implements'
  | 'new'
  | 'jsx'
  | 'decorator';

export type ResolutionConfidence = 'exact' | 'heuristic' | 'unresolved';

export interface SymbolDef {
  id: number;
  name: string;
  kind: string;
  path: string;
  startLine: number;
  endLine: number;
  exported: boolean;
  docstring?: string;
}

export interface UsageHit {
  path: string;
  line: number;
  col: number;
  kind: ReferenceKind;
  enclosing?: SymbolDef;
  receiver?: string;
  confidence: ResolutionConfidence;
  snippet?: string[];
}

export interface CallHit {
  symbol: SymbolDef;
  line: number;
  confidence: ResolutionConfidence;
  via: 'call' | 'extends' | 'implements';
}

export interface Page<T> {
  total: number;
  items: T[];
  omitted: number;
}

export interface SymbolContext {
  symbol: SymbolDef;
  definitions: SymbolDef[];
  definitionsTotal?: number;
  usages: Page<UsageHit>;
  callers: Page<CallHit>;
  callees: Page<CallHit>;
}

export type SymbolContextResponse =
  | SymbolContext
  | { error: 'ambiguous'; candidates: SymbolDef[] };

export interface ImpactReport {
  symbol: SymbolDef;
  directCallers: CallHit[];
  directCallersTotal?: number;
  transitiveCallers: {
    total: number;
    byDepth: { depth: number; symbols: SymbolDef[] }[];
    omitted?: number;
  };
  affectedFiles: { path: string; reason: 'caller' | 'importer' }[];
  affectedFilesTotal?: number;
  affectedTests: { path: string; reason: string }[];
  affectedTestsTotal?: number;
  exportedSurface: boolean;
  crossModule: boolean;
  breakingChange: 'likely' | 'possible' | 'unlikely';
  confidence: ResolutionConfidence;
}

export interface CycleReport {
  files: string[];
  kind: 'import' | 'call';
}

export interface ArchitectureReport {
  files: { path: string; imports: string[] }[];
  entryPoints: SymbolDef[];
  modules: { name: string; files: number; outgoing: number; incoming: number }[];
}

export interface ArchitectureData extends ArchitectureReport {
  cycles: CycleReport[];
}

export interface Hotspot {
  symbol: SymbolDef;
  score: number;
  fanIn: number;
  complexity: number;
  churn: number;
}

export interface EntitySummary {
  id: string;
  type: string;
  name: string;
}

export interface SymbolCommit {
  sha: string;
  message: string;
  author: string;
  date: string;
  change: 'introduced' | 'modified' | 'renamed' | 'reverted' | 'deleted';
  insertions?: number;
  deletions?: number;
  entities: EntitySummary[];
  confidence: 'exact' | 'file-level';
}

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

/** Typed GET against the dashboard API. Throws on non-2xx so callers can
 *  surface the same error state the `useApi` hook renders. */
async function apiGet<T>(path: string, qs: string): Promise<T> {
  const r = await fetch(withProject(path, qs));
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return (await r.json()) as T;
}

export function fetchSymbolSearch(
  query: string,
  limit = 20,
  qs = ''
): Promise<{ symbols: SymbolDef[] }> {
  return apiGet(`/api/symbols/search?q=${encodeURIComponent(query)}&limit=${limit}`, qs);
}

export function fetchSymbolContext(id: number, qs = ''): Promise<SymbolContextResponse> {
  return apiGet(`/api/symbol?id=${id}`, qs);
}

export function fetchImpact(id: number, qs = ''): Promise<ImpactReport> {
  return apiGet(`/api/impact?id=${id}`, qs);
}

export function fetchArchitecture(limit = 200, qs = ''): Promise<ArchitectureData> {
  return apiGet(`/api/architecture?limit=${limit}`, qs);
}

export function fetchHotspots(limit = 20, qs = ''): Promise<Page<Hotspot>> {
  return apiGet(`/api/hotspots?limit=${limit}`, qs);
}

export function fetchHistory(id: number, qs = ''): Promise<SymbolHistory> {
  return apiGet(`/api/history?id=${id}`, qs);
}

/** Fetch a dashboard API endpoint with loading/error state. */
export function useApi<T>(path: string): { data: T | null; loading: boolean; error: string | null } {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetch(path)
      .then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then((d) => {
        if (!cancelled) setData(d as T);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [path]);

  return { data, loading, error };
}

export function State({ loading, error, children }: { loading: boolean; error: string | null; children: React.ReactNode }) {
  if (loading) return <div className="state"><h2>Loading</h2><p>Fetching data…</p></div>;
  if (error) return <div className="state"><h2>Could not load data</h2><p>Check the index exists and the server is running. ({error})</p></div>;
  return <>{children}</>;
}
