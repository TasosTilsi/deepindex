// `search` verb: typed entities via FTS5, plus the mode-aware
// lexical/semantic/hybrid path. Extracted from src/cli.ts; read-only.

import type Database from 'better-sqlite3';
import { getRepoRoot } from '../graph/db.js';
import { syncSafe } from '../git/indexer.js';
import { searchEntities, type SearchHit } from '../git/search.js';
import { hybridSearch, type HybridHit } from '../semantic/search-hybrid.js';
import { commandError, commandOk, parseIntegerOption, type CommandResult } from './result.js';

export type SearchMode = 'lexical' | 'semantic' | 'hybrid';

const SEARCH_MODES: readonly SearchMode[] = ['lexical', 'semantic', 'hybrid'];

export interface SearchCommandOptions {
  query: string;
  /** Raw `--limit` value. Defaults to 10. */
  limit?: number | string;
  mode?: string;
  /** `--semantic` shorthand; `mode` wins when both are supplied. */
  semantic?: boolean;
  json?: boolean;
  /** Repository root for git-sync and semantic config. Defaults to cwd. */
  repoPath?: string;
}

/** Render the lexical entity page, byte-identical to the pre-extraction CLI. */
function renderLexical(hits: SearchHit[]): string {
  if (hits.length === 0) return 'no entities found';
  return hits
    .map((hit) => {
      const lines = [`[${hit.type}] ${hit.name}  (rank ${hit.rank.toFixed(2)})`];
      for (const related of hit.related) {
        lines.push(`  -> ${related.relationship} ${related.type}:${related.name} (${related.context})`);
      }
      return lines.join('\n');
    })
    .join('\n');
}

/** Render semantic/hybrid hits, byte-identical to the pre-extraction CLI. */
function renderHybrid(hits: HybridHit[]): string {
  if (hits.length === 0) return 'no entities found';
  return hits
    .map((hit) => {
      const lines = [`[${hit.kind}] ${hit.label}  (score ${hit.score.toFixed(3)})`];
      if (hit.path) lines.push(`  path: ${hit.path}`);
      if (hit.snippet) lines.push(`  ${hit.snippet}`);
      return lines.join('\n');
    })
    .join('\n');
}

export async function runSearch(
  db: Database.Database,
  opts: SearchCommandOptions
): Promise<CommandResult> {
  const parsedLimit = parseIntegerOption(opts.limit, 1);
  if (parsedLimit === null) {
    return commandError(`deepindex search: invalid --limit: ${String(opts.limit)}`);
  }
  const limit = parsedLimit ?? 10;

  const rawMode = opts.mode ?? (opts.semantic ? 'semantic' : undefined);
  if (rawMode !== undefined && !SEARCH_MODES.includes(rawMode as SearchMode)) {
    return commandError(
      `deepindex search: invalid --mode: ${rawMode} (expected lexical | semantic | hybrid)`
    );
  }
  const mode = rawMode as SearchMode | undefined;
  const repoPath = opts.repoPath ?? getRepoRoot(db) ?? process.cwd();

  try {
    // Incremental git-sync before searching so entities are current.
    syncSafe(db, repoPath);
    if (mode !== undefined) {
      const hits = await hybridSearch(db, opts.query, { mode, limit, repoPath });
      if (opts.json) return commandOk(JSON.stringify(hits, null, 2));
      return commandOk(
        mode === 'lexical'
          ? renderLexical(hits as SearchHit[])
          : renderHybrid(hits as HybridHit[])
      );
    }

    const hits = searchEntities(db, opts.query, limit);
    if (opts.json) return commandOk(JSON.stringify(hits, null, 2));
    return commandOk(renderLexical(hits));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return commandError(`deepindex search: ${message}`, 1);
  }
}
