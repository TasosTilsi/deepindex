import { useEffect, useState } from 'react';
import { State, fetchArchitecture, fetchHotspots, type ArchitectureData } from '../useApi';
import type { Hotspot, Page } from '../../../src/types.js';

interface Props {
  qs: string;
}

/** Read-only architecture overview: entry points, module rollups, import
 *  cycles and the top complexity/risk hotspots. All data comes from the
 *  /api/architecture and /api/hotspots read endpoints. */
export default function Architecture({ qs }: Props) {
  const [architecture, setArchitecture] = useState<ArchitectureData | null>(null);
  const [hotspots, setHotspots] = useState<Page<Hotspot> | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    // Hotspots are secondary: a failure must not blank the architecture report.
    Promise.all([fetchArchitecture(200, qs), fetchHotspots(20, qs).catch(() => null)])
      .then(([arch, hot]) => {
        if (cancelled) return;
        setArchitecture(arch);
        setHotspots(hot);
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
  }, [qs]);

  return (
    <State loading={loading} error={error}>
      <div className="view-header">
        <h1>Architecture</h1>
      </div>
      <p className="sub">Entry points, module rollups, import cycles and complexity hotspots.</p>

      {architecture && (
        <>
          <div className="arch-grid">
            <section className="card">
              <div className="card-title">
                <h2><span className="dot" /> Entry points</h2>
                <span className="mono-label">{architecture.entryPoints.length}</span>
              </div>
              {architecture.entryPoints.length === 0 ? (
                <p className="detail-meta">No entry points detected.</p>
              ) : (
                architecture.entryPoints.map((s) => (
                  <div key={s.id} className="arch-entry">
                    <span className="arch-entry-name">{s.name}</span>
                    <span className="arch-entry-path" title={s.path}>{s.path}</span>
                  </div>
                ))
              )}
            </section>

            <section className="card">
              <div className="card-title">
                <h2><span className="dot" /> Import cycles</h2>
                <span className="mono-label">
                  {architecture.cyclesTotal > architecture.cycles.length
                    ? `showing ${architecture.cycles.length} of ${architecture.cyclesTotal}`
                    : architecture.cyclesTotal}
                </span>
              </div>
              {architecture.cycles.length === 0 ? (
                <p className="detail-meta">No import cycles detected.</p>
              ) : (
                architecture.cycles.map((c, i) => (
                  <div key={`${c.kind}-${i}`} className="arch-cycle">
                    <div className="chips">
                      <span className="chip">{c.kind}</span>
                      <span className="chip">{c.files.length} files</span>
                    </div>
                    <ul className="cycle-files">
                      {c.files.map((f) => <li key={f} title={f}>{f}</li>)}
                    </ul>
                  </div>
                ))
              )}
            </section>
          </div>

          <section className="card" style={{ marginBottom: 16 }}>
            <div className="card-title">
              <h2><span className="dot" /> Module rollups</h2>
              <span className="mono-label">{architecture.modules.length} modules</span>
            </div>
            {architecture.modules.length === 0 ? (
              <p className="detail-meta">No modules detected.</p>
            ) : (
              <table>
                <thead>
                  <tr><th>Module</th><th>Files</th><th>Outgoing</th><th>Incoming</th></tr>
                </thead>
                <tbody>
                  {architecture.modules.map((m) => (
                    <tr key={m.name}>
                      <td className="mono">{m.name}</td>
                      <td>{m.files}</td>
                      <td>{m.outgoing}</td>
                      <td>{m.incoming}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </section>

          <section className="card">
            <div className="card-title">
              <h2><span className="dot" /> Top hotspots</h2>
              <span className="mono-label">{hotspots?.items.length ?? 0} ranked</span>
            </div>
            {hotspots === null ? (
              <p className="detail-meta">Hotspots unavailable.</p>
            ) : hotspots.items.length === 0 ? (
              <p className="detail-meta">No hotspots detected.</p>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th>Symbol</th><th>Kind</th><th>File</th>
                    <th>Score</th><th>Fan-in</th><th>Complexity</th><th>Churn</th>
                  </tr>
                </thead>
                <tbody>
                  {hotspots.items.map((h) => (
                    <tr key={h.symbol.id}>
                      <td className="mono">{h.symbol.name}</td>
                      <td>{h.symbol.kind}</td>
                      <td className="mono">{h.symbol.path}</td>
                      <td>{h.score.toFixed(1)}</td>
                      <td>{h.fanIn}</td>
                      <td>{h.complexity}</td>
                      <td>{h.churn}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {hotspots && hotspots.omitted > 0 && (
              <p className="detail-meta">+{hotspots.omitted} more symbols</p>
            )}
          </section>
        </>
      )}
    </State>
  );
}
