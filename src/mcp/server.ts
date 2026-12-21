// Phase 6: MCP stdio server (D-07). 13 read-only tools over the merged store.
// stderr-only logging — never write to stdout (corrupts MCP protocol).

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type Database from 'better-sqlite3';
import type { z, ZodTypeAny } from 'zod';
import { readVersion } from '../version.js';
import {
  searchKnowledge,
  semanticSearch,
  getEntity,
  getBacklinks,
  getDecisions,
  getBugs,
  getPatterns,
  findSymbol,
  findUsages,
  callGraph,
  impactTool,
  explainSymbol,
  symbolHistoryTool,
  recallTool,
  searchKnowledgeSchema,
  semanticSearchSchema,
  getEntitySchema,
  getBacklinksSchema,
  typeListSchema,
  findSymbolSchema,
  findUsagesSchema,
  callGraphSchema,
  impactSchema,
  explainSymbolSchema,
  symbolHistorySchema,
  recallSchema,
} from './tools.js';

export interface McpServeOptions {
  dbPath?: string;
}

const DEFAULT_DB = '.deepindex.db';

/**
 * Shared envelope for every tool handler. A payload that carries an `error`
 * property is a failed lookup, so the protocol result must set `isError` —
 * otherwise clients treat `{ error: ... }` text as a successful call.
 */
type ToolResult = CallToolResult;

function toolResult(value: unknown): ToolResult {
  const isError =
    typeof value === 'object' && value !== null && 'error' in value;
  const result: ToolResult = {
    content: [{ type: 'text', text: JSON.stringify(value) }],
  };
  if (isError) result.isError = true;
  return result;
}

/** Every read tool carries this suffix; registration appends it once. */
const READ_ONLY_SUFFIX = 'Read-only; may sync index metadata first.';

type ReadToolSchema = Record<string, ZodTypeAny>;

/** The parsed arguments of a raw zod shape, matching the protocol callback. */
type ReadToolArgs<S extends ReadToolSchema> = { [K in keyof S]: z.output<S[K]> };

/**
 * Register one read-only tool. Wraps the handler in the protocol result envelope and
 * appends the shared read-only note, so a new tool cannot forget either. The handler
 * keeps its own sync-before-read call: direct callers (tests, embedders) rely on it.
 */
function registerReadTool<S extends ReadToolSchema>(
  server: McpServer,
  name: string,
  title: string,
  description: string,
  inputSchema: S,
  handler: (args: ReadToolArgs<S>) => unknown | Promise<unknown>
): void {
  // Input and output schema generics are stated concretely: inference cannot see
  // through this function's abstract `S`, and without them the SDK treats the callback
  // as zero-argument. The call sites still check the handler against `S`'s output.
  server.registerTool<ReadToolSchema, ReadToolSchema>(
    name,
    { title, description: `${description} ${READ_ONLY_SUFFIX}`, inputSchema },
    async (args) => toolResult(await handler(args as ReadToolArgs<S>))
  );
}

/** Create the MCP server with 14 read-only tools registered. */
export function createMcpServer(db: Database.Database): McpServer {
  const server = new McpServer(
    // N-01: serverInfo must report the real package version (was a stale
    // hardcoded '0.1.0' literal while --version already read package.json).
    { name: 'deepindex', version: readVersion() },
    {
      instructions:
        'deepindex is an engineering knowledge graph built from this repository. ' +
        'All tools are read-only: they never modify the working tree, git history, or remotes. ' +
        'A query tool may first run an incremental git sync, which updates only DeepIndex ' +
        'index metadata (commits, entities, backlinks) in its local SQLite store. ' +
        'Use search_knowledge for keyword search, semantic_search for hybrid semantic ' +
        '(RRF-fused vector + lexical + file) search, get_decisions/get_bugs/get_patterns to browse by category, ' +
        'get_entity to fetch details by UUID or name, and get_backlinks to explore relationships. ' +
        'For code intelligence, use find_symbol to locate declarations, find_usages for resolved ' +
        'references, call_graph for direct callers/callees, impact for blast radius, explain_symbol ' +
        'for a budgeted composite answer, and symbol_history for symbol or file commit timelines. ' +
        'These code-intelligence tools are read-only too, and each may sync index metadata on read. ' +
        'All responses are JSON.',
    }
  );

  registerReadTool(
    server,
    'deepindex_recall',
    'Recall task context',
    'One task-scoped call: matched symbols, verbatim line-numbered source, call paths, ' +
      'blast radius, affected tests, and the decisions/bugs/patterns/requirements tied to ' +
      'them, fitted to a token budget.',
    recallSchema,
    (args) => recallTool(db, args)
  );

  registerReadTool(
    server,
    'search_knowledge',
    'Search knowledge',
    'Full-text search across entity names and content (FTS5).',
    searchKnowledgeSchema,
    (args) => searchKnowledge(db, args)
  );

  // Additive 7th read-only tool (SRSR-02): hybrid RRF ranking over FTS5 +
  // vec KNN + file retrieval; degrades to lexical FTS5 when embeddings are
  // unavailable (SRSR-03). Handler is async — the embedder contract is async.
  registerReadTool(
    server,
    'semantic_search',
    'Semantic search',
    'Hybrid semantic search: fuses FTS5, vector KNN and file-level retrieval by RRF. ' +
      'Degrades to lexical FTS5 results when embeddings are unavailable; the result carries ' +
      '`degraded` and `degraded_reason`, and a degraded answer is not an error.',
    semanticSearchSchema,
    async (args) => semanticSearch(db, args)
  );

  registerReadTool(
    server,
    'get_entity',
    'Get entity',
    'Fetch a single entity by UUID or exact name, with linked symbols + data-flow.',
    getEntitySchema,
    (args) => getEntity(db, args)
  );

  registerReadTool(
    server,
    'get_backlinks',
    'Get backlinks',
    'Traverse entity relationships (multi-hop with cycle guard).',
    getBacklinksSchema,
    (args) => getBacklinks(db, args)
  );

  registerReadTool(
    server,
    'get_decisions',
    'Get decisions',
    'List decision entities.',
    typeListSchema,
    (args) => getDecisions(db, args)
  );

  registerReadTool(
    server,
    'get_bugs',
    'Get bugs',
    'List bug_fix entities.',
    typeListSchema,
    (args) => getBugs(db, args)
  );

  registerReadTool(
    server,
    'get_patterns',
    'Get patterns',
    'List pattern entities.',
    typeListSchema,
    (args) => getPatterns(db, args)
  );

  // v0.4.0 symbol intelligence: six additive read-only tools. Every handler
  // syncs index metadata first (DI-06) and bounds its response.
  registerReadTool(
    server,
    'find_symbol',
    'Find symbol',
    'Find symbol declarations by name or substring, ranked and bounded.',
    findSymbolSchema,
    (args) => findSymbol(db, args)
  );

  registerReadTool(
    server,
    'find_usages',
    'Find usages',
    'Resolved occurrences of one symbol, with paging, kind filtering and an optional ' +
      'unresolved-usage view. Ambiguous or unknown targets return an explicit error.',
    findUsagesSchema,
    (args) => findUsages(db, args)
  );

  registerReadTool(
    server,
    'call_graph',
    'Call graph',
    'Direct callers and/or callees of one symbol. Ambiguous or unknown targets return ' +
      'an explicit error.',
    callGraphSchema,
    (args) => callGraph(db, args)
  );

  registerReadTool(
    server,
    'impact',
    'Impact analysis',
    'Blast radius for one symbol: direct/transitive callers, affected files and tests, ' +
      'and breaking-change classification.',
    impactSchema,
    (args) => impactTool(db, args)
  );

  registerReadTool(
    server,
    'explain_symbol',
    'Explain symbol',
    'Composite explanation of one symbol: definitions, usages, call graph, impact, ' +
      'history and risk, fitted to a token budget.',
    explainSymbolSchema,
    (args) => explainSymbol(db, args)
  );

  registerReadTool(
    server,
    'symbol_history',
    'Symbol history',
    'Commit timeline for a symbol, or commit history for a file path. Requires exactly ' +
      'one of symbol/path.',
    symbolHistorySchema,
    (args) => symbolHistoryTool(db, args)
  );

  return server;
}

/** Serve over stdio until the transport closes. */
export async function serveMcp(db: Database.Database): Promise<void> {
  const server = createMcpServer(db);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  // Keep the process alive until stdin closes.
  await new Promise<void>((resolvePromise) => {
    process.stdin.on('end', () => resolvePromise());
    process.stdin.on('close', () => resolvePromise());
  });
  await server.close();
}
