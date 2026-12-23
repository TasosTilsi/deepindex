// Deterministic arm-vs-arm measurement for the 0.4.0 recall surface.
//
// Arm A: the pre-0.4.0 way — find_symbol, then explain_symbol on the top hit.
// Arm B: one deepindex_recall(task) call.
//
// Both arms run through the MCP tool handlers (no CLI shortcut), four runs per
// task, median reported. Per repo it also records the tools/list payload size
// the client would see for the default surface and for DEEPINDEX_MCP_TOOLS=all.
//
// Usage: pnpm exec tsx scripts/measure-recall.ts <repo> <db> [runs]

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { initDb } from '../src/graph/db.js';
import { createMcpServer } from '../src/mcp/server.js';
// The same measurement function every shipped surface reports through.
import { tokenCost as tokens } from '../src/explain.js';
import { findSymbol, explainSymbol, recallTool } from '../src/mcp/tools.js';

const RUNS = Number(process.argv[4] ?? 4);
const tasks = Number(process.env.MEASURE_TASKS ?? 3);

function median(values: number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0
    ? Math.round(((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2)
    : (sorted[middle] ?? 0);
}

async function listToolsPayload(env: string | undefined): Promise<{ count: number; tokens: number }> {
  const saved = process.env.DEEPINDEX_MCP_TOOLS;
  if (env === undefined) delete process.env.DEEPINDEX_MCP_TOOLS;
  else process.env.DEEPINDEX_MCP_TOOLS = env;
  const server = createMcpServer(db);
  const client = new Client({ name: 'measure', version: '0.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const listed = await client.listTools();
    return { count: listed.tools.length, tokens: tokens(listed.tools) };
  } finally {
    await client.close();
    await server.close();
    if (saved === undefined) delete process.env.DEEPINDEX_MCP_TOOLS;
    else process.env.DEEPINDEX_MCP_TOOLS = saved;
  }
}

const repo = process.argv[2];
const dbPath = process.argv[3];
if (!repo || !dbPath) {
  console.error('usage: measure-recall.ts <repo> <db> [runs]');
  process.exit(2);
}

const db = initDb(dbPath);
try {
  const topSymbols = db
    .prepare(
      `SELECT s.name AS name, COUNT(*) AS callers
         FROM symbol_refs r
         JOIN symbols s ON s.id = r.target_symbol_id
        GROUP BY s.id
       HAVING callers > 0
        ORDER BY callers DESC, s.name ASC
        LIMIT ?`
    )
    .all(tasks) as { name: string; callers: number }[];

  const surface = {
    default: await listToolsPayload(undefined),
    all: await listToolsPayload('all'),
  };

  const results: Array<{
    task: string;
    armA: { tokens: number; calls: number; wallMs: number };
    armB: { tokens: number; calls: number; wallMs: number };
  }> = [];

  for (const symbol of topSymbols) {
    const task = `how does ${symbol.name} work`;
    const aTokens: number[] = [];
    const bTokens: number[] = [];
    const aWall: number[] = [];
    const bWall: number[] = [];

    for (let run = 0; run < RUNS; run++) {
      let started = performance.now();
      const found = findSymbol(db, { query: symbol.name, limit: 5 });
      const top = found.definitions[0];
      const explained =
        top === undefined
          ? null
          : explainSymbol(db, { symbol: top.id, budget: 4_000, history: true });
      aWall.push(Math.round(performance.now() - started));
      aTokens.push(tokens({ found, explained }));

      started = performance.now();
      const recalled = await recallTool(db, { task, maxTokens: 4_000 });
      bWall.push(Math.round(performance.now() - started));
      bTokens.push(tokens(recalled));
    }

    results.push({
      task,
      armA: { tokens: median(aTokens), calls: 2, wallMs: median(aWall) },
      armB: { tokens: median(bTokens), calls: 1, wallMs: median(bWall) },
    });
  }

  const medianA = median(results.map((row) => row.armA.tokens));
  const medianB = median(results.map((row) => row.armB.tokens));
  console.log(
    JSON.stringify(
      {
        repo,
        db: dbPath,
        runsPerTask: RUNS,
        surface,
        tasks: results,
        medianTokens: { armA: medianA, armB: medianB },
        tokenDelta: medianA === 0 ? 0 : Number((((medianB - medianA) / medianA) * 100).toFixed(1)),
      },
      null,
      2
    )
  );
} finally {
  db.close();
}
