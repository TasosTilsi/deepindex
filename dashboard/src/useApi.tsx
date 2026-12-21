import { useEffect, useState } from 'react';
import { withProject } from './util';

// v0.4.0 code-intelligence contracts come from the server types so the
// dashboard compiles against the same shapes the API returns.
import type {
  ArchitectureReport,
  CallHit,
  CycleReport,
  EntitySummary,
  Hotspot,
  ImpactReport,
  Page,
  ReferenceKind,
  ResolutionConfidence,
  SymbolCommit,
  SymbolContext,
  SymbolDef,
  SymbolHistory,
  UsageHit,
} from '../../src/types.js';

export type {
  ReferenceKind,
  ResolutionConfidence,
  SymbolDef,
  UsageHit,
  CallHit,
  Page,
  SymbolContext,
  ImpactReport,
  CycleReport,
  ArchitectureReport,
  Hotspot,
  EntitySummary,
  SymbolCommit,
  SymbolHistory,
};

export type SymbolContextResponse =
  | SymbolContext
  | { error: 'ambiguous'; candidates: SymbolDef[] };

export interface ArchitectureData extends ArchitectureReport {
  cycles: CycleReport[];
  /** True total before paging; `cycles` is capped by the API. */
  cyclesTotal: number;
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
