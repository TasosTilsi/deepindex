import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { createGitFixture } from './helpers/git-fixture.js';
import { initDb } from '../src/graph/db.js';
import { buildGraph } from '../src/graph/build.js';
import { gitSync } from '../src/git/indexer.js';
import { runHistory } from '../src/commands/history.js';
import { runExplain } from '../src/commands/explain.js';

function commit(root: string, file: string, content: string, message: string): string {
  writeFileSync(join(root, file), content);
  execFileSync('git', ['add', '-A'], { cwd: root, stdio: 'ignore' });
  execFileSync('git', ['commit', '-q', '-m', message], { cwd: root, stdio: 'ignore' });
  return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root }).toString().trim();
}

describe('history and explain sync git before querying', () => {
  let db: Database.Database | null = null;

  afterEach(() => {
    db?.close();
    db = null;
  });

  it('sees a commit made after the last index in both verbs', async () => {
    const root = createGitFixture();
    db = initDb(join(root, '.deepindex.db'));
    await buildGraph(db, root);
    gitSync(db, root);

    const sha = commit(
      root,
      'src/version.ts',
      'export const VERSION = "2.0.0";\nexport const SYNC_FLAG = true;\n',
      'feat: commit made after the last index'
    );

    // File history reads the indexed commits table, so only the sync makes this visible.
    const history = runHistory(db, {
      target: 'src/version.ts',
      path: true,
      repoPath: root,
      json: true,
    });
    expect(history.exitCode).toBe(0);
    const page = JSON.parse(history.output) as { items: Array<{ sha: string }> };
    expect(page.items.map((item) => item.sha)).toContain(sha);

    // Explain's timeline falls back to the same table when the file is no longer at HEAD.
    const explained = runExplain(db, { symbol: 'VERSION', repoPath: root, json: true });
    expect(explained.exitCode).toBe(0);
    const result = JSON.parse(explained.output) as {
      history?: { commits: Array<{ sha: string }> };
    };
    expect(result.history?.commits.map((c) => c.sha)).toContain(sha);
  });
});
