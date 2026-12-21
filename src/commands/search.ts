// `search` verb: hybrid by default when the vector layer is ready, lexical
// fallback otherwise. `--lexical` forces the lexical page. Extracted from
// src/cli.ts; read-only.

import type Database from 'better-sqlite3';
import { getRepoRoot } from '../graph/db.js';
import { syncSafe } from '../git/indexer.js';
import { searchEntities, type SearchHit } from '../git/search.js';
import { hybridSearch, type HybridHit } from '../semantic/search-hybrid.js';
import { semanticState, warnSemanticOnce } from '../semantic/embed.js';
import type { Embedder } from '../semantic/embedder.js';
import { commandError, commandOk, parseIntegerOption, type CommandResult } from './result.js';

export interface SearchCommandOptions {
  query: string;
  /** Raw `--limit` value. Defaults to 10. */
  limit?: number | string;
  /** `--lexical`: force the lexical page even when vectors are ready. */
  lexical?: boolean;
  json?: boolean;
  /** Repository root for git-sync and semantic config. Defaults to cwd. */
  repoPath?: string;
  /** Fake/injected embedder (tests) — wins over the model cache. */
  embedder?: Embedder;
  /** Loader-spy injection (tests). */
  loader?: (m: string) => Promise<Embedder>;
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
  const repoPath = opts.repoPath ?? getRepoRoot(db) ?? process.cwd();

  // Hybrid is the default only when the vector layer is ready; otherwise the
  // legacy lexical page is returned, matching the documented fallback state.
  let mode: 'lexical' | 'hybrid' = opts.lexical ? 'lexical' : 'hybrid';
  let degradedReason: string | undefined;
  if (mode === 'hybrid') {
    const state = semanticState(db, repoPath, {
      modelAvailable: Boolean(opts.embedder ?? opts.loader),
    });
    if (state.state !== 'ready') {
      mode = 'lexical';
      degradedReason = state.reason ?? state.state;
    }
  }

  try {
    // Incremental git-sync before searching so entities are current.
    syncSafe(db, repoPath);
    const hits = await hybridSearch(db, opts.query, {
      mode,
      limit,
      repoPath,
      embedder: opts.embedder,
      loader: opts.loader,
      onDegrade: (reason) => {
        degradedReason = reason;
      },
    });

    if (degradedReason !== undefined) {
      warnSemanticOnce(
        'search-degraded',
        `deepindex search: semantic degraded (${degradedReason}) — lexical results`
      );
    }
    if (opts.json) {
      return commandOk(
        JSON.stringify(
          {
            mode,
            degraded: degradedReason !== undefined,
            ...(degradedReason !== undefined ? { degraded_reason: degradedReason } : {}),
            results: hits,
          },
          null,
          2
        )
      );
    }
    return commandOk(
      mode === 'lexical' ? renderLexical(hits as SearchHit[]) : renderHybrid(hits as HybridHit[])
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return commandError(`deepindex search: ${message}`, 1);
  }
}
