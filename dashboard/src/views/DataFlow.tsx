import { useState } from 'react';
import { useApi, State } from '../useApi';
import { withProject } from '../util';
import { ErDataMap, LayeredDataMap, type DataflowData } from '../DataMap';

type Mode = 'layered' | 'er';

export default function DataFlow({ qs = '' }: { qs?: string }) {
  const { data, loading, error } = useApi<DataflowData>(withProject('/api/dataflow', qs));
  const [mode, setMode] = useState<Mode>('layered');

  return (
    <State loading={loading} error={error}>
      <div className="view-header">
        <h1>Data Flow</h1>
      </div>
      <p className="sub">
        {mode === 'layered'
          ? 'Services, the queries they run, and the tables those queries touch — laid out left to right.'
          : 'Tables as entities and shared queries as the relationships between them.'}
      </p>
      {data && data.tables.length === 0 ? (
        <div className="state"><h2>No data-flow indexed</h2><p>Index a repo with SQL/data-flow to see the diagram.</p></div>
      ) : (
        <>
          <div className="graph-toolbar" style={{ position: 'static', marginBottom: 16, display: 'inline-flex' }}>
            <button className={`filter-btn ${mode === 'layered' ? 'on' : ''}`} onClick={() => setMode('layered')}>
              Layered
            </button>
            <button className={`filter-btn ${mode === 'er' ? 'on' : ''}`} onClick={() => setMode('er')}>
              ER
            </button>
          </div>
          {data && (mode === 'layered' ? <LayeredDataMap data={data} /> : <ErDataMap data={data} />)}
        </>
      )}
    </State>
  );
}
