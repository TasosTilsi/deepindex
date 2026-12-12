// Cross-surface consistency for the v0.4.0 code-intelligence surfaces.
//
// The same symbol query must produce the same ids and counts through the CLI
// command modules, the MCP tool handlers, the dashboard API and the library
// exports. The fixture is a real temp repo indexed by `buildGraph`, so this is
// an integration check of the shared query core rather than a shape mock.
//
// MCP handlers run `syncSafe(db, process.cwd())` before querying. The tests
// chdir into an empty, non-git directory for those calls so a sync attempt
// cannot perturb the fixture store, and restore the cwd in `finally`.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type Database from 'better-sqlite3';
import { initDb, closeDb } from '../src/graph/db.js';
import { buildGraph } from '../src/graph/build.js';
import { findSymbols } from '../src/index.js';
import type {
  ExplainResult,
  SymbolContext,
  SymbolDef,
} from '../src/index.js';
import { runFind } from '../src/commands/find.js';
import { runExplain } from '../src/commands/explain.js';
import { findSymbol, explainSymbol } from '../src/mcp/tools.js';
import { apiSymbolSearch, apiSymbol, apiImpact } from '../src/dashboard/api.js';

const HELPER_SOURCE = 'export function helper(x: number) { return x + 1; }\n';
const CALLER_SOURCE =
  "import { helper } from './a.js';\nexport function caller() { return helper(1); }\n";

function writeRepoFile(dir: string, relPath: string, content: string): void {
  const full = join(dir, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

describe('cross-surface consistency', () => {
  let tmpRoot: string;
  let repoDir: string;
  let nonGitDir: string;
  let db: Database.Database;
  let helperId: number;

  beforeAll(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'deepindex-cross-surface-'));
    repoDir = join(tmpRoot, 'repo');
    nonGitDir = join(tmpRoot, 'non-git');
    mkdirSync(nonGitDir, { recursive: true });

    writeRepoFile(repoDir, 'src/a.ts', HELPER_SOURCE);
    writeRepoFile(repoDir, 'src/b.ts', CALLER_SOURCE);

    // Keep the store outside the walked repository so the .db file is never a candidate.
    db = initDb(join(tmpRoot, 'surface.db'));
    await buildGraph(db, repoDir);

    const row = db
      .prepare(
        `SELECT s.id AS id
           FROM symbols s
           JOIN files f ON f.id = s.file_id
          WHERE f.path = 'src/a.ts' AND s.name = 'helper'`
      )
      .get() as { id: number } | undefined;
    expect(row).toBeDefined();
    helperId = row!.id;
  });

  afterAll(() => {
    closeDb();
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('find agrees across CLI, MCP, dashboard and library exports, deterministically', () => {
    const originalCwd = process.cwd();
    try {
      process.chdir(nonGitDir);

      const run = () => {
        const cli = runFind(db, { query: 'helper', json: true });
        expect(cli.exitCode).toBe(0);
        return {
          cli: (JSON.parse(cli.output) as SymbolDef[]).map((hit) => hit.id),
          mcp: findSymbol(db, { query: 'helper' }).definitions.map((hit) => hit.id),
          dashboard: apiSymbolSearch(db, 'helper').symbols.map((hit) => hit.id),
          library: findSymbols(db, 'helper').map((hit) => hit.id),
        };
      };

      const first = run();
      expect(first.cli).toEqual([helperId]);
      expect(first.mcp).toEqual(first.cli);
      expect(first.dashboard).toEqual(first.cli);
      expect(first.library).toEqual(first.cli);
      expect(run()).toEqual(first);
    } finally {
      process.chdir(originalCwd);
    }
  });

  it('renders 1-based lines in CLI text while machine surfaces keep 0-based startLine', () => {
    const originalCwd = process.cwd();
    try {
      process.chdir(nonGitDir);

      // Fixture source is one line, so its tree-sitter row is 0.
      const text = runFind(db, { query: 'helper' });
      expect(text.exitCode).toBe(0);
      expect(text.output).toContain('src/a.ts:1');
      expect(text.output).not.toContain('src/a.ts:0');

      const json = runFind(db, { query: 'helper', json: true });
      const [cliHit] = JSON.parse(json.output) as SymbolDef[];
      expect(cliHit).toMatchObject({ path: 'src/a.ts', startLine: 0 });

      const [mcpHit] = findSymbol(db, { query: 'helper' }).definitions;
      expect(mcpHit).toMatchObject({ path: 'src/a.ts', startLine: 0 });

      const [dashboardHit] = apiSymbolSearch(db, 'helper').symbols;
      expect(dashboardHit).toMatchObject({ path: 'src/a.ts', startLine: 0 });

      const context = apiSymbol(db, helperId) as SymbolContext;
      expect(context.symbol.startLine).toBe(0);
    } finally {
      process.chdir(originalCwd);
    }
  });

  it('explain agrees on the target id, definitions and core counts, deterministically', () => {
    const originalCwd = process.cwd();
    try {
      process.chdir(nonGitDir);

      const run = () => {
        const cli = runExplain(db, {
          symbol: 'helper',
          history: false,
          json: true,
          repoPath: nonGitDir,
        });
        expect(cli.exitCode).toBe(0);
        const cliResult = JSON.parse(cli.output) as ExplainResult;
        const mcpResult = explainSymbol(db, {
          symbol: 'helper',
          history: false,
        }) as ExplainResult;
        const context = apiSymbol(db, cliResult.target.id) as SymbolContext;
        const report = apiImpact(db, cliResult.target.id)!;

        return {
          cli: {
            target: cliResult.target.id,
            definitions: cliResult.definitions.map((def) => def.id),
            usages: cliResult.usages.total,
            callers: cliResult.callers.total,
            callees: cliResult.callees.total,
            directCallers: cliResult.impact.directCallers.map((hit) => hit.symbol.id),
            breakingChange: cliResult.impact.breakingChange,
          },
          mcp: {
            target: mcpResult.target.id,
            definitions: mcpResult.definitions.map((def) => def.id),
            usages: mcpResult.usages.total,
            callers: mcpResult.callers.total,
            callees: mcpResult.callees.total,
            directCallers: mcpResult.impact.directCallers.map((hit) => hit.symbol.id),
            breakingChange: mcpResult.impact.breakingChange,
          },
          dashboard: {
            target: context.symbol.id,
            definitions: context.definitions.map((def) => def.id),
            usages: context.usages.total,
            callers: context.callers.total,
            callees: context.callees.total,
            directCallers: report.directCallers.map((hit) => hit.symbol.id),
            breakingChange: report.breakingChange,
          },
        };
      };

      const first = run();
      expect(first.cli.target).toBe(helperId);
      expect(first.cli.definitions).toEqual([helperId]);
      expect(first.cli.callers).toBeGreaterThanOrEqual(1);
      expect(first.mcp).toEqual(first.cli);
      expect(first.dashboard).toEqual(first.cli);
      expect(run()).toEqual(first);
    } finally {
      process.chdir(originalCwd);
    }
  });
});
