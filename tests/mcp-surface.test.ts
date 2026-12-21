// 0.4.0 surface flip: `deepindex_recall` is the only tool listed by default.
// The other 13 stay implemented and come back through DEEPINDEX_MCP_TOOLS, with
// `all` restoring the exact pre-0.4.0 menu.

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initDb } from '../src/graph/db.js';
import { createMcpServer } from '../src/mcp/server.js';

const OTHERS = [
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
];

function listedTools(): string[] {
  const dir = mkdtempSync(join(tmpdir(), 'deepindex-surface-'));
  const db = initDb(join(dir, 'surface.db'));
  try {
    const server = createMcpServer(db);
    return Object.keys(
      (server as unknown as { _registeredTools: Record<string, unknown> })._registeredTools
    );
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

const original = process.env.DEEPINDEX_MCP_TOOLS;
afterEach(() => {
  if (original === undefined) delete process.env.DEEPINDEX_MCP_TOOLS;
  else process.env.DEEPINDEX_MCP_TOOLS = original;
});

describe('MCP surface flip', () => {
  it('lists exactly deepindex_recall by default', () => {
    delete process.env.DEEPINDEX_MCP_TOOLS;
    expect(listedTools()).toEqual(['deepindex_recall']);
  });

  it('restores the full 14-tool menu with DEEPINDEX_MCP_TOOLS=all', () => {
    process.env.DEEPINDEX_MCP_TOOLS = 'all';
    const names = listedTools();
    expect(names).toHaveLength(14);
    expect(names).toEqual(expect.arrayContaining([...OTHERS, 'deepindex_recall']));
  });

  it('lists only the named tools, plus recall, from a comma-separated list', () => {
    process.env.DEEPINDEX_MCP_TOOLS = ' search_knowledge , explain_symbol , not_a_tool ';
    const names = listedTools();
    expect(names.sort()).toEqual(['deepindex_recall', 'explain_symbol', 'search_knowledge']);
  });

  it('keeps a named tool registered exactly once', () => {
    process.env.DEEPINDEX_MCP_TOOLS = 'search_knowledge,search_knowledge';
    expect(listedTools().sort()).toEqual(['deepindex_recall', 'search_knowledge']);
  });

  it('shrinks instructions to the store, the entry point and the way back', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-surface-instructions-'));
    const db = initDb(join(dir, 'i.db'));
    try {
      const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
      const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
      const server = createMcpServer(db);
      const client = new Client({ name: 'surface-test', version: '0.0.1' });
      const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
      await server.connect(serverTransport);
      await client.connect(clientTransport);
      let instructions = '';
      try {
        instructions = client.getInstructions() ?? '';
      } finally {
        await client.close();
        await server.close();
      }
      expect(instructions.length).toBeGreaterThan(0);
      expect(instructions).toContain('deepindex_recall');
      expect(instructions).toContain('DEEPINDEX_MCP_TOOLS');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
