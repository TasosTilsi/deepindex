// A single selection's 1-hop neighborhood as a static SVG. No physics, no canvas, no
// graph library: at most one center and MAX_NODES neighbors, which renders instantly
// inside a detail panel. The whole-graph view this replaces pulled 1.27 MB and 9,476
// edges and ran a force simulation over 200 nodes.

export interface NeighborhoodNode {
  id: string;
  label: string;
  type: string;
  /** False for synthetic centers such as a commit row. */
  selectable?: boolean;
}

export interface NeighborhoodEdge {
  from: string;
  to: string;
  label: string;
}

const TYPE_COLOR: Record<string, string> = {
  decision: '#1f6c9f',
  bug_fix: '#9f2f2d',
  pattern: '#346538',
  tech_debt: '#956400',
  breaking_change: '#9f2f2d',
  security_fix: '#9f2f2d',
  workflow: '#1f6c9f',
  concept: '#787774',
  commit: '#787774',
};

const MAX_NODES = 24;
const WIDTH = 320;
const HEIGHT = 236;
const RING = 86;
const LABEL_MAX = 20;

function short(text: string, max = LABEL_MAX): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export default function Neighborhood({
  center,
  nodes,
  edges,
  onSelect,
  onSelectLabel,
}: {
  center?: NeighborhoodNode;
  nodes: NeighborhoodNode[];
  edges: NeighborhoodEdge[];
  onSelect?(id: string): void;
  onSelectLabel?: string;
}) {
  const shown = nodes.slice(0, MAX_NODES);
  const overflow = Math.max(0, nodes.length - shown.length);
  const cx = center ? WIDTH / 2 : WIDTH / 2;
  const cy = center ? HEIGHT / 2 : HEIGHT / 2;
  const positions = new Map<string, { x: number; y: number }>();
  if (center) positions.set(center.id, { x: cx, y: cy });
  const ringCount = Math.max(1, shown.length);
  shown.forEach((node, index) => {
    const angle = (Math.PI * 2 * index) / ringCount - Math.PI / 2;
    positions.set(node.id, {
      x: cx + Math.cos(angle) * RING,
      y: cy + Math.sin(angle) * RING,
    });
  });

  const clickable = (node: NeighborhoodNode): boolean =>
    node.selectable !== false && node.id !== center?.id && onSelect !== undefined;

  if (shown.length === 0 && !center) return null;

  return (
    <figure className="neighborhood">
      <svg
        viewBox={`0 0 ${WIDTH} ${HEIGHT}`}
        role="img"
        aria-label={`Neighborhood: ${center?.label ?? 'selection'} and ${shown.length} linked entities`}
      >
        {edges.slice(0, 48).map((edge, index) => {
          const from = positions.get(edge.from);
          const to = positions.get(edge.to);
          if (!from || !to) return null;
          const mx = (from.x + to.x) / 2;
          const my = (from.y + to.y) / 2;
          return (
            <g key={`${edge.from}-${edge.to}-${index}`}>
              <line
                x1={from.x}
                y1={from.y}
                x2={to.x}
                y2={to.y}
                stroke="rgba(17,17,17,0.22)"
                strokeWidth={1}
              />
              {edges.length <= 10 && edge.label !== '' && (
                <text x={mx} y={my - 3} textAnchor="middle" className="neighborhood-edge-label">
                  {short(edge.label, 14)}
                </text>
              )}
            </g>
          );
        })}
        {center && (
          <g>
            <circle
              cx={cx}
              cy={cy}
              r={9}
              fill={TYPE_COLOR[center.type] ?? '#787774'}
              stroke="#ffffff"
              strokeWidth={2}
            />
            <text x={cx} y={cy + 22} textAnchor="middle" className="neighborhood-label">
              {short(center.label)}
            </text>
            <title>{center.label}</title>
          </g>
        )}
        {shown.map((node) => {
          const position = positions.get(node.id);
          if (!position) return null;
          const select = clickable(node);
          return (
            <g
              key={node.id}
              onClick={select ? () => onSelect?.(node.id) : undefined}
              className={select ? 'neighborhood-node selectable' : 'neighborhood-node'}
              role={select ? 'button' : undefined}
              tabIndex={select ? 0 : undefined}
              onKeyDown={
                select
                  ? (event) => {
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault();
                        onSelect?.(node.id);
                      }
                    }
                  : undefined
              }
            >
              <circle
                cx={position.x}
                cy={position.y}
                r={6}
                fill={TYPE_COLOR[node.type] ?? '#787774'}
                stroke="#ffffff"
                strokeWidth={2}
              />
              <text
                x={position.x}
                y={position.y + 17}
                textAnchor="middle"
                className="neighborhood-label"
              >
                {short(node.label)}
              </text>
              <title>{`${node.type}: ${node.label}`}</title>
            </g>
          );
        })}
      </svg>
      {(overflow > 0 || onSelectLabel !== undefined) && (
        <figcaption className="neighborhood-caption">
          {overflow > 0 ? `+${overflow} more not shown` : onSelectLabel}
        </figcaption>
      )}
    </figure>
  );
}
