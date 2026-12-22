import { useMemo, useState } from 'react';
import { useApi, State } from '../useApi';
import { withProject } from '../util';
import Neighborhood from '../Neighborhood';
import { ErDataMap, LayeredDataMap, type DataflowData } from '../DataMap';

/** Test and fixture SQL is most of the raw model (66 of 99 queries on deepindex itself). */
function isTestFile(file: string): boolean {
  return /(^|\/)(tests?|__tests__|fixtures?)\//.test(file) || /\.(test|spec)\./i.test(file);
}

/** The SQL extractor also picks up string literals that only look like table names
 *  (`a`, `HEAD`, `history.ts`). Keep names that can plausibly be SQL identifiers. */
const RESERVED = new Set([
  'HEAD',
  'SELECT',
  'FROM',
  'WHERE',
  'INSERT',
  'UPDATE',
  'DELETE',
  'CREATE',
  'TABLE',
  'JOIN',
  'INTO',
  'VALUES',
  'SET',
  'OF',
  'ON',
  'AS',
  'BY',
  'FOR',
  'WITH',
  'GROUP',
  'ORDER',
  'LIMIT',
  'OFFSET',
  'UNION',
  'ALL',
  'DISTINCT',
  'CASE',
  'WHEN',
  'THEN',
  'ELSE',
  'END',
  'AND',
  'OR',
  'NOT',
  'NULL',
]);

function isPlausibleTable(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]{1,62}$/.test(name) && !RESERVED.has(name.toUpperCase());
}

function baseName(file: string): string {
  return file.split('/').pop() ?? file;
}

export default function DataFlow({ qs = '' }: { qs?: string }) {
  const { data, loading, error } = useApi<DataflowData>(withProject('/api/dataflow', qs));
  const [includeTests, setIncludeTests] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [overview, setOverview] = useState<null | 'layered' | 'er'>(null);

  const model = useMemo(() => {
    if (!data) return null;
    const serviceByFile = new Map(data.services.map((s) => [s.file, s.service]));
    const queryById = new Map(data.queries.map((q) => [q.id, q]));
    const keptQueries = data.queries.filter((q) => includeTests || !isTestFile(q.file));
    const keptIds = new Set(keptQueries.map((q) => q.id));
    const tables = data.tables
      .map((table) => ({ table, queryIds: table.queryIds.filter((id) => keptIds.has(id)) }))
      .filter((entry) => isPlausibleTable(entry.table.name))
      .sort(
        (left, right) =>
          right.queryIds.length - left.queryIds.length ||
          left.table.name.localeCompare(right.table.name)
      );
    return { tables, queryById, serviceByFile, hiddenQueries: data.queries.length - keptQueries.length };
  }, [data, includeTests]);

  const visible = (model?.tables ?? []).filter(
    (entry) => search.trim() === '' || entry.table.name.toLowerCase().includes(search.trim().toLowerCase())
  );

  const active = model?.tables.find((entry) => entry.table.name === selected) ?? null;
  const activeQueries = active
    ? active.queryIds
        .map((id) => model!.queryById.get(id))
        .filter((query): query is NonNullable<typeof query> => query !== undefined)
    : [];
  const activeServices = [...new Set(activeQueries.map((query) => query.file))];

  return (
    <State loading={loading} error={error}>
      <div className="view-header">
        <h1>Data Flow</h1>
      </div>
      <p className="sub">
        Pick a table: the queries that touch it, and the services their files belong to.
      </p>

      {data && (
        <div className="graph-toolbar" style={{ position: 'static', marginBottom: 16, display: 'inline-flex', flexWrap: 'wrap' }}>
          <button className={`filter-btn ${overview === null ? 'on' : ''}`} onClick={() => setOverview(null)}>
            Table explorer
          </button>
          <button className={`filter-btn ${overview === 'layered' ? 'on' : ''}`} onClick={() => setOverview('layered')}>
            Overview · layered
          </button>
          <button className={`filter-btn ${overview === 'er' ? 'on' : ''}`} onClick={() => setOverview('er')}>
            Overview · ER
          </button>
          <label className="datamap-toggle">
            <input type="checkbox" checked={includeTests} onChange={(event) => setIncludeTests(event.target.checked)} />
            include tests/fixtures
          </label>
        </div>
      )}

      {!data || data.tables.length === 0 ? (
        <div className="state"><h2>No data-flow indexed</h2><p>Index a repo with SQL/data-flow to see it.</p></div>
      ) : overview !== null ? (
        overview === 'layered' ? <LayeredDataMap data={data} /> : <ErDataMap data={data} />
      ) : (
        <div className="dataflow-layout">
          <div className="dataflow-list">
            <input
              className="dataflow-search"
              placeholder="Filter tables…"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
            <div className="search-meta">
              <span>{visible.length} tables</span>
              {model && !includeTests && model.hiddenQueries > 0 && (
                <span>{model.hiddenQueries} test/fixture queries hidden</span>
              )}
            </div>
            {visible.map(({ table, queryIds }) => (
              <button
                key={table.name}
                className={`dataflow-item ${selected === table.name ? 'on' : ''}`}
                onClick={() => setSelected(table.name)}
              >
                <span className="dataflow-item-name">{table.name}</span>
                <span className="dataflow-item-count">{queryIds.length}</span>
              </button>
            ))}
            {visible.length === 0 && <p className="detail-meta">No table matches this filter.</p>}
          </div>
          <div className="dataflow-detail">
            {active === null ? (
              <div className="state" style={{ padding: 24 }}>
                <h2>Select a table</h2>
                <p>The diagram shows its queries; the lists below name the files that run them.</p>
              </div>
            ) : (
              <>
                <div className="dataflow-detail-head">
                  <h2 className="mono-label">{active.table.name}</h2>
                  <span className="detail-meta">
                    {activeQueries.length} quer{activeQueries.length === 1 ? 'y' : 'ies'} ·{' '}
                    {activeServices.length} file{activeServices.length === 1 ? '' : 's'}
                  </span>
                </div>
                <Neighborhood
                  center={{ id: `t:${active.table.name}`, label: active.table.name, type: 'concept' }}
                  nodes={activeQueries.map((query) => ({
                    id: `q:${query.id}`,
                    label: `q${query.id} ${baseName(query.file)}`,
                    type: 'workflow',
                    selectable: false,
                  }))}
                  edges={activeQueries.map((query) => ({
                    from: `t:${active.table.name}`,
                    to: `q:${query.id}`,
                    label: '',
                  }))}
                />
                <section>
                  <h3 className="detail-section-title">Queries</h3>
                  {activeQueries.length === 0 ? (
                    <p className="detail-meta">No retained query touches this table.</p>
                  ) : (
                    activeQueries.slice(0, 40).map((query) => {
                      const service = model?.serviceByFile.get(query.file);
                      return (
                        <div key={query.id} className="related-row">
                          <span className="related-name">
                            <span className="material-symbols-outlined" style={{ fontSize: 14 }}>database</span>
                            <span className="name-text">q{query.id} · {query.file}</span>
                          </span>
                          <span className="related-rel">{service || baseName(query.file)}</span>
                        </div>
                      );
                    })
                  )}
                  {activeQueries.length > 40 && (
                    <p className="detail-meta">+{activeQueries.length - 40} more</p>
                  )}
                </section>
                <section>
                  <h3 className="detail-section-title">Services</h3>
                  {activeServices.length === 0 ? (
                    <p className="detail-meta">No service file.</p>
                  ) : (
                    activeServices.map((file) => (
                      <div key={file} className="related-row">
                        <span className="related-name">
                          <span className="material-symbols-outlined" style={{ fontSize: 14 }}>dns</span>
                          <span className="name-text">{model?.serviceByFile.get(file) || file}</span>
                        </span>
                        <span className="related-rel">{baseName(file)}</span>
                      </div>
                    ))
                  )}
                </section>
              </>
            )}
          </div>
        </div>
      )}
    </State>
  );
}
