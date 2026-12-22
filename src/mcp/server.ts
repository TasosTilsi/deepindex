// Phase 6: MCP stdio server (D-07). 13 optional read-only tools plus the default
// `deepindex_recall` over the merged store.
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
  getDecisions,
  getBugs,
  getPatterns,
  getBacklinks,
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

/** The one tool listed by default in 0.4.0. */
const DEFAULT_LISTED_TOOLS = ['deepindex_recall'] as const;

/** The other 13, re-enableable by name or with `DEEPINDEX_MCP_TOOLS=all`. */
const OPTIONAL_TOOLS = [
  'search_knowledge',
  'semantic_search',
  'get_entity',
  'get_backlinks',
  'get_decisions',
  'get_bugs',
  'get_patterns',
  'find_symbol',
  'find_usages',
  'call_graph',
  'impact',
  'explain_symbol',
  'symbol_history',
] as const;

/**
 * Which tools this server lists. `deepindex_recall` is always listed; the other
 * 13 come back from `DEEPINDEX_MCP_TOOLS` (comma-separated names, or `all`).
 * Unknown names are ignored rather than failing the server.
 */
export function listedToolNames(env = process.env.DEEPINDEX_MCP_TOOLS): Set<string> {
  const listed = new Set<string>(DEFAULT_LISTED_TOOLS);
  const requested = (env ?? '').trim();
  if (requested === '') return listed;
  if (requested.toLowerCase() === 'all') {
    for (const name of OPTIONAL_TOOLS) listed.add(name);
    return listed;
  }
  for (const raw of requested.split(',')) {
    const name = raw.trim();
    if ((OPTIONAL_TOOLS as readonly string[]).includes(name)) listed.add(name);
  }
  return listed;
}

/** Create the MCP server with the listed read-only tools registered. */
export function createMcpServer(db: Database.Database): McpServer {
  const listed = listedToolNames();
  const server = new McpServer(
    // N-01: serverInfo must report the real package version (was a stale
    // hardcoded '0.1.0' literal while --version already read package.json).
    { name: 'deepindex', version: readVersion() },
    {
      instructions:
        'deepindex is an engineering knowledge graph built from this repository. All tools are ' +
        'read-only and never modify the working tree, git history, or remotes; a query may first ' +
        'run an incremental git sync that updates only DeepIndex metadata in its local SQLite ' +
        'store. Call deepindex_recall({ task }) first for any code question: one call returns ' +
        'matched symbols with line-numbered source, call paths, blast radius, affected tests, and ' +
        'the decisions, bug fixes, patterns and requirements tied to them. The other 13 tools are ' +
        'unlisted by default; set DEEPINDEX_MCP_TOOLS to a comma-separated list of tool names, or ' +
        'to "all", to restore the previous menu. All responses are JSON.',
    }
  );

  /** Register only when this server lists the tool (0.4.0 surface flip). */
  const register = <S extends ReadToolSchema>(
    name: string,
    title: string,
    description: string,
    inputSchema: S,
    handler: (args: ReadToolArgs<S>) => unknown | Promise<unknown>
  ): void => {
    if (!listed.has(name)) return;
    registerReadTool(server, name, title, description, inputSchema, handler);
  };

  // Always listed: it is the entry point the instructions name.
  register(
    'deepindex_recall',
    'Recall task context',
    'One task-scoped call: matched symbols, verbatim line-numbered source, call paths, ' +
      'blast radius, affected tests, and the decisions/bugs/patterns/requirements tied to ' +
      'them, fitted to a token budget.',
    recallSchema,
    (args) => recallTool(db, args)
  );

  register(
    'search_knowledge',
    'Search knowledge',
    'Full-text search across entity names and content (FTS5).',
    searchKnowledgeSchema,
    (args) => searchKnowledge(db, args)
  );

  // Additive 7th read-only tool (SRSR-02): hybrid RRF ranking over FTS5 +
  // vec KNN + file retrieval; degrades to lexical FTS5 when embeddings are
  // unavailable (SRSR-03). Handler is async — the embedder contract is async.
  register(
    'semantic_search',
    'Semantic search',
    'Hybrid semantic search: fuses FTS5, vector KNN and file-level retrieval by RRF. ' +
      'Degrades to lexical FTS5 results when embeddings are unavailable; the result carries ' +
      '`degraded` and `degraded_reason`, and a degraded answer is not an error.',
    semanticSearchSchema,
    async (args) => semanticSearch(db, args)
  );

  register(
    'get_entity',
    'Get entity',
    'Fetch a single entity by UUID or exact name, with linked symbols + data-flow.',
    getEntitySchema,
    (args) => getEntity(db, args)
  );

  register(
    'get_backlinks',
    'Get backlinks',
    'Traverse entity relationships (multi-hop with cycle guard).',
    getBacklinksSchema,
    (args) => getBacklinks(db, args)
  );

  register(
    'get_decisions',
    'Get decisions',
    'List decision entities.',
    typeListSchema,
    (args) => getDecisions(db, args)
  );

  register(
    'get_bugs',
    'Get bugs',
    'List bug_fix entities.',
    typeListSchema,
    (args) => getBugs(db, args)
  );

  register(
    'get_patterns',
    'Get patterns',
    'List pattern entities.',
    typeListSchema,
    (args) => getPatterns(db, args)
  );

  // v0.4.0 symbol intelligence: six additive read-only tools. Every handler
  // syncs index metadata first (DI-06) and bounds its response.
  register(
    'find_symbol',
    'Find symbol',
    'Find symbol declarations by name or substring, ranked and bounded.',
    findSymbolSchema,
    (args) => findSymbol(db, args)
  );

  register(
    'find_usages',
    'Find usages',
    'Resolved occurrences of one symbol, with paging, kind filtering and an optional ' +
      'unresolved-usage view. Ambiguous or unknown targets return an explicit error.',
    findUsagesSchema,
    (args) => findUsages(db, args)
  );

  register(
    'call_graph',
    'Call graph',
    'Direct callers and/or callees of one symbol. Ambiguous or unknown targets return ' +
      'an explicit error.',
    callGraphSchema,
    (args) => callGraph(db, args)
  );

  register(
    'impact',
    'Impact analysis',
    'Blast radius for one symbol: direct/transitive callers, affected files and tests, ' +
      'and breaking-change classification.',
    impactSchema,
    (args) => impactTool(db, args)
  );

  register(
    'explain_symbol',
    'Explain symbol',
    'Composite explanation of one symbol: definitions, usages, call graph, impact, ' +
      'history and risk, fitted to a token budget.',
    explainSymbolSchema,
    (args) => explainSymbol(db, args)
  );

  register(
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
