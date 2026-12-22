// Static SVG views of the SQL data-flow model. Both are layout-only: no physics, no
// canvas, no graph library. The layered view answers "which code queries which table",
// the ER view answers "which queries join which tables".

export interface Table {
  name: string;
  queryIds: number[];
}
export interface Query {
  id: number;
  file: string;
}
export interface Service {
  file: string;
  service: string;
}
export interface DataflowData {
  tables: Table[];
  queries: Query[];
  services: Service[];
  /** Rows the API withheld (test/fixture SQL) when includeTests=false. */
  hidden?: { queries: number; tables: number };
}

const ROW = 18;
const PAD = 18;
const FONT = 9;

function short(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function truncateColumn<T>(items: T[]): { items: T[]; hidden: number } {
  const LIMIT = 400;
  return { items: items.slice(0, LIMIT), hidden: Math.max(0, items.length - LIMIT) };
}

/** A: services -> queries -> tables, one row per item, edges left to right. */
export function LayeredDataMap({ data }: { data: DataflowData }) {
  const services = truncateColumn([...data.services].sort((a, b) => a.file.localeCompare(b.file)));
  const queries = truncateColumn([...data.queries].sort((a, b) => a.id - b.id));
  const tables = truncateColumn([...data.tables].sort((a, b) => a.name.localeCompare(b.name)));
  const hidden = services.hidden + queries.hidden + tables.hidden;

  const rows = Math.max(services.items.length, queries.items.length, tables.items.length);
  const height = Math.max(320, rows * ROW + PAD * 2);
  const width = 760;
  const colService = 130;
  const colQuery = 380;
  const colTable = 640;

  const serviceY = new Map(services.items.map((s, i) => [s.file, PAD + i * ROW + ROW / 2]));
  const queryY = new Map(queries.items.map((q, i) => [q.id, PAD + i * ROW + ROW / 2]));
  const tableY = new Map(tables.items.map((t, i) => [t.name, PAD + i * ROW + ROW / 2]));

  return (
    <div className="datamap">
      <svg viewBox={`0 0 ${width} ${height}`} style={{ minWidth: width }} role="img" aria-label="Layered data flow: services, queries, tables">
        <text x={colService - 70} y={10} className="datamap-col-label">services</text>
        <text x={colQuery - 70} y={10} className="datamap-col-label">queries</text>
        <text x={colTable - 70} y={10} className="datamap-col-label">tables</text>
        {services.items.map((s) => {
          const y = serviceY.get(s.file);
          if (y === undefined) return null;
          return (
            <g key={`s:${s.file}`}>
              <rect x={colService - 66} y={y - 6} width={132} height={13} rx={2} className="datamap-box service" />
              <text x={colService - 60} y={y + 3} className="datamap-text">{short(s.service === '' ? s.file : s.service, 24)}</text>
            </g>
          );
        })}
        {queries.items.map((q) => {
          const y = queryY.get(q.id);
          if (y === undefined) return null;
          const serviceYValue = serviceY.get(q.file);
          return (
            <g key={`q:${q.id}`}>
              {serviceYValue !== undefined && (
                <line x1={colService + 66} y1={serviceYValue} x2={colQuery - 34} y2={y} className="datamap-edge" />
              )}
              {tables.items
                .filter((t) => t.queryIds.includes(q.id))
                .map((t) => {
                  const ty = tableY.get(t.name);
                  return ty === undefined ? null : (
                    <line key={`${q.id}-${t.name}`} x1={colQuery + 34} y1={y} x2={colTable - 66} y2={ty} className="datamap-edge" />
                  );
                })}
              <rect x={colQuery - 34} y={y - 6} width={68} height={13} rx={2} className="datamap-box query" />
              <text x={colQuery} y={y + 3} textAnchor="middle" className="datamap-text">
                q{q.id} · {short(q.file.split('/').pop() ?? q.file, 14)}
              </text>
            </g>
          );
        })}
        {tables.items.map((t) => {
          const y = tableY.get(t.name);
          if (y === undefined) return null;
          return (
            <g key={`t:${t.name}`}>
              <rect x={colTable - 66} y={y - 6} width={132} height={13} rx={2} className="datamap-box table" />
              <text x={colTable - 60} y={y + 3} className="datamap-text">{short(t.name, 22)}</text>
            </g>
          );
        })}
      </svg>
      {hidden > 0 && <p className="datamap-caption">+{hidden} items not shown</p>}
    </div>
  );
}

/** B: ER-style map. Tables are boxes; every query touching two or more tables is a
 *  diamond connected to each table it uses. Single-table queries are counted only. */
export function ErDataMap({ data }: { data: DataflowData }) {
  const tables = [...data.tables].sort((a, b) => a.name.localeCompare(b.name));
  const columns = Math.max(3, Math.ceil(Math.sqrt(tables.length * 1.4)));
  const boxW = 140;
  const boxH = 26;
  const gapX = 34;
  const gapY = 46;
  const width = PAD * 2 + columns * boxW + (columns - 1) * gapX;
  const rows = Math.ceil(tables.length / columns);
  const height = Math.max(300, PAD * 2 + rows * boxH + (rows - 1) * gapY);

  const position = new Map<string, { x: number; y: number }>();
  tables.forEach((table, index) => {
    const column = index % columns;
    const row = Math.floor(index / columns);
    position.set(table.name, {
      x: PAD + column * (boxW + gapX) + boxW / 2,
      y: PAD + row * (boxH + gapY) + boxH / 2 + 10,
    });
  });

  const queries = data.queries
    .map((query) => ({
      query,
      tables: tables.filter((table) => table.queryIds.includes(query.id)),
    }))
    .filter((entry) => entry.tables.length >= 2);
  const singleTableQueries = data.queries.length - queries.length;

  return (
    <div className="datamap">
      <svg viewBox={`0 0 ${width} ${height}`} style={{ minWidth: width }} role="img" aria-label="Entity-relationship map of tables and the queries that join them">
        {queries.map(({ query, tables: connected }) => {
          const points = connected
            .map((table) => position.get(table.name))
            .filter((point): point is { x: number; y: number } => point !== undefined);
          if (points.length < 2) return null;
          const cx = points.reduce((sum, point) => sum + point.x, 0) / points.length;
          const cy = points.reduce((sum, point) => sum + point.y, 0) / points.length;
          return (
            <g key={`q:${query.id}`}>
              {points.map((point, index) => (
                <line key={index} x1={cx} y1={cy} x2={point.x} y2={point.y} className="datamap-edge" />
              ))}
              <rect x={cx - 7} y={cy - 7} width={14} height={14} transform={`rotate(45 ${cx} ${cy})`} className="datamap-box query" />
              <text x={cx} y={cy + 20} textAnchor="middle" className="datamap-text dim">q{query.id}</text>
            </g>
          );
        })}
        {tables.map((table) => {
          const point = position.get(table.name);
          if (!point) return null;
          return (
            <g key={`t:${table.name}`}>
              <rect x={point.x - boxW / 2} y={point.y - boxH / 2} width={boxW} height={boxH} rx={3} className="datamap-box table" />
              <text x={point.x} y={point.y + 3} textAnchor="middle" className="datamap-text">{short(table.name, 24)}</text>
              <title>{`${table.name} · ${table.queryIds.length} queries`}</title>
            </g>
          );
        })}
      </svg>
      {singleTableQueries > 0 && (
        <p className="datamap-caption">
          {singleTableQueries} single-table quer{singleTableQueries === 1 ? 'y' : 'ies'} not drawn
        </p>
      )}
    </div>
  );
}
