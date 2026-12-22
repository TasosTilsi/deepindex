import { useEffect, useState } from 'react';
import {
  useApi,
  fetchHistory,
  fetchImpact,
  fetchSymbolContext,
  type SymbolContextResponse,
} from './useApi';
import type { CommitEntry, ImpactReport, SymbolHistory } from '../../src/types.js';
import Neighborhood from './Neighborhood';
import { withProject, timeAgo } from './util';

/** What is shown in the right detail panel. Entity selections carry just an
 *  id (detail fetched via /api/entity); symbol selections carry the numeric
 *  symbol id (context + impact fetched read-only); commit selections embed the
 *  row the Episodes view already loaded. */
export type Selection =
  | { kind: 'entity'; id: string }
  | { kind: 'symbol'; id: number }
  | { kind: 'commit'; commit: CommitEntry }
  | null;

interface EntityDetail {
  entity: {
    id: string;
    type: string;
    name: string;
    content: string;
    tags: string[];
    created_at: string;
    last_seen: string;
    commit_sha: string | null;
  };
  commit: { sha: string; message: string; author: string; author_date: string } | null;
  related: { id: string; type: string; name: string; relationship: string; context: string }[];
}

interface Props {
  selection: Selection;
  qs: string;
  onClose(): void;
  onSelectEntity(id: string): void;
  onSelectSymbol(id: number): void;
}

export default function DetailPanel(props: Props) {
  const { selection } = props;
  if (!selection) return null;
  if (selection.kind === 'entity') return <EntityPanel {...props} id={selection.id} />;
  if (selection.kind === 'symbol') return <SymbolPanel {...props} id={selection.id} />;
  return <CommitPanel {...props} commit={selection.commit} />;
}

function PanelFrame({ chip, title, meta, onClose, children, actions }: {
  chip: string;
  title: string;
  meta: string;
  onClose(): void;
  children: React.ReactNode;
  actions: React.ReactNode;
}) {
  return (
    <aside className="detail-panel">
      <div className="detail-head">
        <div className="detail-head-row">
          <span className="detail-chip">{chip}</span>
          <button className="icon-btn" onClick={onClose} title="Close">
            <span className="material-symbols-outlined">close</span>
          </button>
        </div>
        <h1 className="detail-title">{title}</h1>
        <div className="detail-meta">{meta}</div>
      </div>
      <div className="detail-body">
        {children}
        <div className="detail-actions">{actions}</div>
      </div>
    </aside>
  );
}

function EntityPanel({ id, qs, onClose, onSelectEntity }: Props & { id: string }) {
  const { data, loading, error } = useApi<EntityDetail>(withProject(`/api/entity?id=${encodeURIComponent(id)}`, qs));
  if (loading) return <aside className="detail-panel"><div className="state"><h2>Loading…</h2></div></aside>;
  if (error || !data) return <aside className="detail-panel"><div className="state"><h2>Could not load entity</h2><p>{error}</p></div></aside>;
  const e = data.entity;
  return (
    <PanelFrame
      chip={e.type.replace('_', ' ')}
      title={e.name}
      meta={`${e.id} · ${timeAgo(e.created_at)}`}
      onClose={onClose}
      actions={<button className="btn" onClick={onClose}>Close</button>}
    >
      <section>
        <h3 className="detail-section-title">Content</h3>
        <div className="detail-content">{e.content}</div>
      </section>
      {e.tags.length > 0 && (
        <section>
          <h3 className="detail-section-title">Metadata Tags</h3>
          <div className="chips">{e.tags.map((t) => <span key={t} className="chip">#{t}</span>)}</div>
        </section>
      )}
      {data.commit && (
        <section>
          <h3 className="detail-section-title">Source Episode</h3>
          <div className="related-row" onClick={() => undefined}>
            <span className="related-name">
              <span className="material-symbols-outlined" style={{ fontSize: 14 }}>commit</span>
              <span className="name-text">{data.commit.message}</span>
            </span>
            <span className="related-rel">{timeAgo(data.commit.author_date)}</span>
          </div>
        </section>
      )}
      <section>
        <h3 className="detail-section-title">Neighborhood</h3>
        <Neighborhood
          center={{ id: e.id, label: e.name, type: e.type }}
          nodes={data.related.map((r) => ({ id: r.id, label: r.name, type: r.type }))}
          edges={data.related.map((r) => ({
            from: r.id,
            to: e.id,
            label: r.relationship.replace('inverse:', ''),
          }))}
          onSelect={onSelectEntity}
        />
      </section>
      <section>
        <h3 className="detail-section-title">Inferred Relations</h3>
        {data.related.length === 0 ? (
          <p className="detail-meta">No relations.</p>
        ) : (
          data.related.map((r) => (
            <div key={`${r.id}-${r.relationship}`} className="related-row" onClick={() => onSelectEntity(r.id)}>
              <span className="related-name">
                <span className="material-symbols-outlined" style={{ fontSize: 14 }}>link</span>
                <span className="name-text">{r.name}</span>
              </span>
              <span className="related-rel">{r.relationship.replace('inverse:', '')}</span>
            </div>
          ))
        )}
      </section>
    </PanelFrame>
  );
}

interface RelatedRowData {
  key: string;
  icon: string;
  label: string;
  meta: string;
  onClick?: () => void;
}

/** One symbol-detail list section (definitions/usages/callers/callees). */
function RelatedSection({
  title,
  emptyText,
  rows,
  omitted,
}: {
  title: string;
  emptyText: string;
  rows: RelatedRowData[];
  omitted?: number;
}) {
  return (
    <section>
      <h3 className="detail-section-title">{title}</h3>
      {rows.length === 0 ? (
        <p className="detail-meta">{emptyText}</p>
      ) : (
        rows.map((row) => (
          <div key={row.key} className="related-row" onClick={row.onClick}>
            <span className="related-name">
              <span className="material-symbols-outlined" style={{ fontSize: 14 }}>{row.icon}</span>
              <span className="name-text">{row.label}</span>
            </span>
            <span className="related-rel">{row.meta}</span>
          </div>
        ))
      )}
      {omitted !== undefined && omitted > 0 && (
        <p className="detail-meta">+{omitted} more</p>
      )}
    </section>
  );
}

function SymbolPanel({ id, qs, onClose, onSelectSymbol }: Props & { id: number }) {
  const [context, setContext] = useState<SymbolContextResponse | null>(null);
  const [impactReport, setImpactReport] = useState<ImpactReport | null>(null);
  const [history, setHistory] = useState<SymbolHistory | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    // Impact and history are enhancements: a failure there must not hide the
    // symbol context, so each degrades to null independently.
    Promise.all([
      fetchSymbolContext(id, qs),
      fetchImpact(id, qs).catch(() => null),
      fetchHistory(id, qs).catch(() => null),
    ])
      .then(([ctx, report, timeline]) => {
        if (cancelled) return;
        setContext(ctx);
        setImpactReport(report);
        setHistory(timeline);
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
  }, [id, qs]);

  if (loading) return <aside className="detail-panel"><div className="state"><h2>Loading…</h2></div></aside>;
  if (error || !context) {
    return <aside className="detail-panel"><div className="state"><h2>Could not load symbol</h2><p>{error}</p></div></aside>;
  }

  if ('error' in context) {
    return (
      <PanelFrame
        chip="ambiguous"
        title="Ambiguous symbol"
        meta={`${context.candidates.length} candidates · id ${id}`}
        onClose={onClose}
        actions={<button className="btn" onClick={onClose}>Close</button>}
      >
        <section>
          <h3 className="detail-section-title">Candidates</h3>
          {context.candidates.map((c) => (
            <div key={c.id} className="related-row" onClick={() => onSelectSymbol(c.id)}>
              <span className="related-name">
                <span className="material-symbols-outlined" style={{ fontSize: 14 }}>data_object</span>
                <span className="name-text">{c.name}</span>
              </span>
              <span className="related-rel">{c.path}:{c.startLine + 1}</span>
            </div>
          ))}
        </section>
      </PanelFrame>
    );
  }

  const symbol = context.symbol;
  const usage = context.usages;
  const callers = context.callers;
  const callees = context.callees;

  return (
    <PanelFrame
      chip={symbol.kind}
      title={symbol.name}
      meta={`${symbol.path}:${symbol.startLine + 1}–${symbol.endLine + 1} · id ${symbol.id}`}
      onClose={onClose}
      actions={<button className="btn" onClick={onClose}>Close</button>}
    >
      <section>
        <h3 className="detail-section-title">Overview</h3>
        <div className="chips">
          <span className="chip">{symbol.kind}</span>
          {symbol.exported && <span className="chip">exported</span>}
          <span className="chip">{context.definitionsTotal ?? context.definitions.length} definitions</span>
          <span className="chip">{usage.total} usages</span>
        </div>
        {symbol.docstring && (
          <div className="detail-content" style={{ marginTop: 10 }}>{symbol.docstring}</div>
        )}
      </section>

      {impactReport && (
        <section>
          <h3 className="detail-section-title">Impact</h3>
          <div className="chips">
            <span className="chip">breaking: {impactReport.breakingChange}</span>
            <span className="chip">{impactReport.crossModule ? 'cross-module' : 'single-module'}</span>
            <span className="chip">
              {impactReport.directCallersTotal ?? impactReport.directCallers.length} direct callers
            </span>
            <span className="chip">{impactReport.transitiveCallers.total} transitive</span>
            <span className="chip">
              {impactReport.affectedFilesTotal ?? impactReport.affectedFiles.length} files
            </span>
            <span className="chip">
              {impactReport.affectedTestsTotal ?? impactReport.affectedTests.length} tests
            </span>
          </div>
          {impactReport.affectedTests.length > 0 && (
            <div style={{ marginTop: 10 }}>
              {impactReport.affectedTests.map((t) => (
                <div key={t.path} className="related-row">
                  <span className="related-name">
                    <span className="material-symbols-outlined" style={{ fontSize: 14 }}>science</span>
                    <span className="name-text">{t.path}</span>
                  </span>
                  <span className="related-rel">{t.reason}</span>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      <section>
        <h3 className="detail-section-title">History</h3>
        {history === null ? (
          <p className="detail-meta">History unavailable.</p>
        ) : history.commits.length === 0 ? (
          <p className="detail-meta">No commits recorded.</p>
        ) : (
          <div className="timeline">
            {history.commits.map((c) => (
              <div key={c.sha} className="tl-row" style={{ cursor: 'default' }}>
                <span className="tl-dot" />
                <div className="tl-main">
                  <div className="tl-title" title={c.message}>{c.message}</div>
                  <div className="tl-sub">
                    <span className="mono-label">{c.sha.slice(0, 8)}</span>
                    <span>{c.date.slice(0, 10)}</span>
                    <span>{c.author}</span>
                    <span className="tl-tag">{c.change}</span>
                    <span className="mono-label">{c.confidence}</span>
                  </div>
                  {c.entities.length > 0 && (
                    <div className="chips" style={{ marginTop: 6 }}>
                      {c.entities.map((e) => (
                        <span key={e.id} className="chip">{e.type.replace('_', ' ')}: {e.name}</span>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>

      <RelatedSection
        title="Definitions"
        emptyText="No definitions found."
        rows={context.definitions.map((d) => ({
          key: String(d.id),
          icon: 'data_object',
          label: d.name,
          meta: `${d.path}:${d.startLine + 1}`,
          onClick: () => onSelectSymbol(d.id),
        }))}
      />

      <RelatedSection
        title="Usages"
        emptyText="No usages found."
        omitted={usage.omitted}
        rows={usage.items.map((u, i) => ({
          key: `${u.path}:${u.line}:${u.col}:${i}`,
          icon: 'link',
          label: `${u.path}:${u.line}`,
          meta: `${u.kind} · ${u.confidence}`,
        }))}
      />

      <RelatedSection
        title="Callers"
        emptyText="No callers found."
        omitted={callers.omitted}
        rows={callers.items.map((c) => ({
          key: `${c.symbol.id}-${c.callSitePath}-${c.line}`,
          icon: 'call_made',
          label: c.symbol.name,
          meta: `${c.callSitePath}:${c.line}`,
          onClick: () => onSelectSymbol(c.symbol.id),
        }))}
      />

      <RelatedSection
        title="Callees"
        emptyText="No callees found."
        omitted={callees.omitted}
        rows={callees.items.map((c) => ({
          key: `${c.symbol.id}-${c.callSitePath}-${c.line}`,
          icon: 'call_received',
          label: `${c.callSitePath}:${c.line}`,
          meta: `${c.symbol.path}:${c.symbol.name}`,
          onClick: () => onSelectSymbol(c.symbol.id),
        }))}
      />
    </PanelFrame>
  );
}

function CommitPanel({ commit, onClose, onSelectEntity }: Props & { commit: CommitEntry }) {
  const c = commit;
  return (
    <PanelFrame
      chip="episode"
      title={c.message}
      meta={`${c.sha.slice(0, 8)} · ${c.author} · ${timeAgo(c.author_date)}`}
      onClose={onClose}
      actions={<button className="btn" onClick={onClose}>Close</button>}
    >
      <section>
        <h3 className="detail-section-title">Changes</h3>
        <div className="chips">
          <span className="chip">+{c.insertions}</span>
          <span className="chip">−{c.deletions}</span>
          <span className="chip">{c.commit_type}</span>
        </div>
      </section>
      <section>
        <h3 className="detail-section-title">Neighborhood</h3>
        <Neighborhood
          center={{ id: `commit:${c.sha}`, label: c.sha.slice(0, 8), type: 'commit' }}
          nodes={c.entities.map((e) => ({ id: e.id, label: e.name, type: e.type }))}
          edges={c.entities.map((e) => ({
            from: `commit:${c.sha}`,
            to: e.id,
            label: 'touched',
          }))}
          onSelect={onSelectEntity}
        />
      </section>
      <section>
        <h3 className="detail-section-title">Extracted Entities</h3>
        {c.entities.length === 0 ? (
          <p className="detail-meta">No entities extracted.</p>
        ) : (
          c.entities.map((e) => (
            <div key={e.id} className="related-row" onClick={() => onSelectEntity(e.id)}>
              <span className="related-name">
                <span className="material-symbols-outlined" style={{ fontSize: 14 }}>category</span>
                <span className="name-text">{e.name}</span>
              </span>
              <span className="related-rel">{e.type.replace('_', ' ')}</span>
            </div>
          ))
        )}
        {c.entityCount > c.entities.length && (
          <p className="detail-meta">+{c.entityCount - c.entities.length} more</p>
        )}
      </section>
    </PanelFrame>
  );
}