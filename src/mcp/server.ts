// Phase 6: MCP stdio server (D-07). 7 read-only tools over the merged store.
// stderr-only logging — never write to stdout (corrupts MCP protocol).

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type Database from 'better-sqlite3';
import { readVersion } from '../version.js';
import {
  searchKnowledge,
  semanticSearch,
  getEntity,
  getBacklinks,
  getDecisions,
  getBugs,
  getPatterns,
  searchKnowledgeSchema,
  semanticSearchSchema,
  getEntitySchema,
  getBacklinksSchema,
  typeListSchema,
} from './tools.js';

export interface McpServeOptions {
  dbPath?: string;
}

const DEFAULT_DB = '.deepindex.db';

/** Create the MCP server with 7 read-only tools registered. */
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
        'All responses are JSON.',
    }
  );

  server.registerTool(
    'search_knowledge',
    { title: 'Search knowledge', description: 'Full-text search across entity names and content (FTS5). Read-only; may sync index metadata first.', inputSchema: searchKnowledgeSchema },
    (args) => ({ content: [{ type: 'text', text: JSON.stringify(searchKnowledge(db, args)) }] })
  );

  // Additive 7th read-only tool (SRSR-02): hybrid RRF ranking over FTS5 +
  // vec KNN + file retrieval; degrades to lexical FTS5 when embeddings are
  // unavailable (SRSR-03). Handler is async — the embedder contract is async.
  server.registerTool(
    'semantic_search',
    {
      title: 'Semantic search',
      description:
        'Hybrid semantic search: fuses FTS5, vector KNN and file-level retrieval by RRF. ' +
        'Degrades to lexical FTS5 results when embeddings are unavailable. ' +
        'Read-only; may sync index metadata first.',
      inputSchema: semanticSearchSchema,
    },
    async (args) => ({
      content: [{ type: 'text', text: JSON.stringify(await semanticSearch(db, args)) }],
    })
  );

  server.registerTool(
    'get_entity',
    { title: 'Get entity', description: 'Fetch a single entity by UUID or exact name, with linked symbols + data-flow. Read-only; may sync index metadata first.', inputSchema: getEntitySchema },
    (args) => ({ content: [{ type: 'text', text: JSON.stringify(getEntity(db, args)) }] })
  );

  server.registerTool(
    'get_backlinks',
    { title: 'Get backlinks', description: 'Traverse entity relationships (multi-hop with cycle guard). Read-only; may sync index metadata first.', inputSchema: getBacklinksSchema },
    (args) => ({ content: [{ type: 'text', text: JSON.stringify(getBacklinks(db, args)) }] })
  );

  server.registerTool(
    'get_decisions',
    { title: 'Get decisions', description: 'List decision entities. Read-only; may sync index metadata first.', inputSchema: typeListSchema },
    (args) => ({ content: [{ type: 'text', text: JSON.stringify(getDecisions(db, args)) }] })
  );

  server.registerTool(
    'get_bugs',
    { title: 'Get bugs', description: 'List bug_fix entities. Read-only; may sync index metadata first.', inputSchema: typeListSchema },
    (args) => ({ content: [{ type: 'text', text: JSON.stringify(getBugs(db, args)) }] })
  );

  server.registerTool(
    'get_patterns',
    { title: 'Get patterns', description: 'List pattern entities. Read-only; may sync index metadata first.', inputSchema: typeListSchema },
    (args) => ({ content: [{ type: 'text', text: JSON.stringify(getPatterns(db, args)) }] })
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
