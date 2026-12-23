// Phase 6 / 0.4.0: UserPromptSubmit hook — one freshness and health line.
//
// It used to push a pointer list (topFiles, entity names, health) on every
// prompt. That retrieval shape is the one this project measured as weaker than a
// single task-scoped call, and it charged prompt tokens on every turn. The hook
// now reports only what the agent needs to decide whether to call
// `deepindex_recall`: how old the index is and whether it is worth trusting.

import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { initDb } from '../graph/db.js';
import { getHealth, loadConfig } from '../health.js';

export interface HookResult {
  ok: boolean;
  message: string;
}

/** Human-readable age of the store file, e.g. `just now`, `12m`, `3h`, `2d`. */
export function storeAge(dbPath: string, now = Date.now()): string {
  try {
    const ageMs = now - statSync(dbPath).mtimeMs;
    if (ageMs < 60_000) return 'just now';
    const minutes = Math.floor(ageMs / 60_000);
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h`;
    return `${Math.floor(hours / 24)}d`;
  } catch {
    return 'unknown';
  }
}

/**
 * UserPromptSubmit: emit `deepindex: index <age>, health <n>, recall available`.
 * No retrieval, no file paths, no entity list. Silent when there is no store or
 * the store cannot be read: a hook must never add noise to a broken setup.
 *
 * `task` is accepted for the OpenCode argv path but deliberately unused.
 */
export async function userPromptSubmit(
  _task: string,
  repoPath: string,
  dbPath = '.deepindex.db'
): Promise<HookResult> {
  const absRepo = resolve(repoPath);
  if (!existsSync(absRepo)) return { ok: false, message: `repo not found: ${absRepo}` };
  // The installer's command runs from the repository; a caller passing a
  // relative path means "inside this repo".
  const storePath = existsSync(dbPath) ? dbPath : join(absRepo, dbPath);
  if (!existsSync(storePath)) return { ok: true, message: '' };
  try {
    const db = initDb(storePath);
    try {
      const report = getHealth(db, { config: loadConfig(absRepo) });
      return {
        ok: true,
        message: `deepindex: index ${storeAge(storePath)}, health ${report.score}, recall available`,
      };
    } finally {
      db.close();
    }
  } catch {
    return { ok: true, message: '' };
  }
}
