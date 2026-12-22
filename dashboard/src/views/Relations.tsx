import { useState } from 'react';
import { useApi, State } from '../useApi';
import Neighborhood from '../Neighborhood';
import { withProject } from '../util';

interface Relation {
  from_id: string;
  to_id: string;
  relationship: string;
  context: string;
  from_name: string;
  from_type: string;
  to_name: string;
  to_type: string;
}

export default function Relations({ qs, onSelectEntity }: { qs: string; onSelectEntity(id: string): void }) {
  const { data, loading, error } = useApi<Relation[]>(withProject('/api/relations?limit=100', qs));
  const [expanded, setExpanded] = useState<string | null>(null);
  return (
    <State loading={loading} error={error}>
      <div className="view-header">
        <h1>Relations</h1>
      </div>
      <p className="sub">Edges between entities — inferred relationships across the knowledge graph.</p>
      {data && data.length === 0 ? (
        <div className="state"><h2>No relations</h2><p>Index a repo with git history to extract backlinks.</p></div>
      ) : (
        <>
          <div className="search-meta"><span>Found: {data?.length ?? 0} edges</span></div>
          {data?.map((r) => {
            const key = `${r.from_id}-${r.to_id}-${r.relationship}`;
            const isOpen = expanded === key;
            return (
              <div key={key} className="rel-item">
                <div className="rel-row" onClick={() => onSelectEntity(r.from_id)}>
                  <span className="rel-name" role="button" tabIndex={0} style={{ flexShrink: 0, cursor: 'pointer' }} onClick={() => onSelectEntity(r.from_id)}>
                    {r.from_name}
                  </span>
                  <span className="rel-arrow material-symbols-outlined">arrow_forward</span>
                  <span className="rel-rel">{r.relationship.replace('inverse:', '')}</span>
                  <span className="rel-arrow material-symbols-outlined">arrow_forward</span>
                  <span
                    className="rel-name"
                    role="button"
                    tabIndex={0}
                    style={{ flexShrink: 0, cursor: 'pointer' }}
                    onClick={(event) => { event.stopPropagation(); onSelectEntity(r.to_id); }}
                  >
                    {r.to_name}
                  </span>
                  <span className="rel-context">{r.context}</span>
                  <button
                    className="icon-btn"
                    title={isOpen ? 'Hide neighborhood' : 'Show neighborhood'}
                    onClick={(event) => { event.stopPropagation(); setExpanded(isOpen ? null : key); }}
                  >
                    <span className="material-symbols-outlined">account_tree</span>
                  </button>
                </div>
                {isOpen && (
                  <Neighborhood
                    center={{ id: r.from_id, label: r.from_name, type: r.from_type }}
                    nodes={[{ id: r.to_id, label: r.to_name, type: r.to_type }]}
                    edges={[{ from: r.from_id, to: r.to_id, label: r.relationship.replace('inverse:', '') }]}
                    onSelect={onSelectEntity}
                  />
                )}
              </div>
            );
          })}
        </>
      )}
    </State>
  );
}