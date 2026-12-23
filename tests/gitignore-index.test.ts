// Indexing honours .gitignore by asking git for the file list (tracked + untracked,
// minus ignored). This keeps generated output, local scratch files and secrets out of
// the symbol graph without users repeating their ignore rules in .deepindex.toml.

import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { initDb } from '../src/graph/db.js';
import { buildGraph } from '../src/graph/build.js';

function makeGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'deepindex-gitignore-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'generated-out'), { recursive: true });
  writeFileSync(
    join(dir, '.gitignore'),
    ['generated-out/', 'ignored.ts', 'node_modules/', ''].join('\n')
  );
  writeFileSync(join(dir, 'src', 'tracked.ts'), 'export const tracked = 1;\n');
  writeFileSync(join(dir, 'src', 'untracked.ts'), 'export const untracked = 2;\n');
  writeFileSync(join(dir, 'generated-out', 'bundle.ts'), 'export const generated = 3;\n');
  writeFileSync(join(dir, 'ignored.ts'), 'export const ignored = 4;\n');
  mkdirSync(join(dir, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(dir, 'node_modules', 'pkg', 'index.ts'), 'export const dep = 5;\n');
  const run = (...args: string[]): void => {
    execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  };
  run('init', '-q', '-b', 'main');
  run('config', 'user.email', 'test@example.com');
  run('config', 'user.name', 'Test');
  run('add', 'src/tracked.ts', '.gitignore');
  run('commit', '-q', '-m', 'feat: initial scaffold');
  return dir;
}

function indexedFiles(db: Database.Database): string[] {
  return (
    db.prepare('SELECT path FROM files ORDER BY path').all() as { path: string }[]
  ).map((row) => row.path);
}

describe('gitignore-aware indexing', () => {
  it('indexes tracked and untracked files but not ignored ones', async () => {
    const repo = makeGitRepo();
    const db = initDb(join(repo, 'default.db'));
    try {
      await buildGraph(db, repo);
      const paths = indexedFiles(db);
      expect(paths).toContain('src/tracked.ts');
      expect(paths).toContain('src/untracked.ts');
      expect(paths).not.toContain('ignored.ts');
      expect(paths.some((path) => path.startsWith('generated-out/'))).toBe(false);
      expect(paths.some((path) => path.startsWith('node_modules/'))).toBe(false);
    } finally {
      db.close();
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('respect_gitignore = false restores the filesystem walk', async () => {
    const repo = makeGitRepo();
    writeFileSync(
      join(repo, '.deepindex.toml'),
      '[index]\nrespect_gitignore = false\n'
    );
    const db = initDb(join(repo, 'noignore.db'));
    try {
      await buildGraph(db, repo);
      const paths = indexedFiles(db);
      expect(paths).toContain('ignored.ts');
      expect(paths).toContain('generated-out/bundle.ts');
      // Default directory ignores still apply even when gitignore is not consulted.
      expect(paths.some((path) => path.startsWith('node_modules/'))).toBe(false);
    } finally {
      db.close();
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
