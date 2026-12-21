import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initDb } from '../src/graph/db.js';
import { readTextWithin } from '../src/fs-safe.js';
import { explain } from '../src/explain.js';

/**
 * The database is untrusted input (issue #27, S1): a cloned repo can ship a `.deepindex.db`
 * whose `files.path` points outside the checkout, and `explain_symbol(include_snippets)`
 * would read that file back into the model's context.
 */
describe('readTextWithin', () => {
  let dir: string;
  let root: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'deepindex-fs-safe-'));
    root = join(dir, 'repo');
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'ok.ts'), 'export const ok = 1;\n');
    writeFileSync(join(dir, 'secret.ts'), 'SECRET=leak\n');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('reads a file under the root', () => {
    expect(readTextWithin(root, 'src/ok.ts')).toContain('export const ok');
  });

  it('rejects an absolute path even when it is inside the root', () => {
    expect(() => readTextWithin(root, join(root, 'src', 'ok.ts'))).toThrow(/absolute path/);
  });

  it('rejects a .. escape', () => {
    expect(() => readTextWithin(root, '../secret.ts')).toThrow(/escapes the indexed root/);
  });

  it('rejects a symlink that resolves outside the root', () => {
    symlinkSync(join(dir, 'secret.ts'), join(root, 'src', 'link.ts'));
    expect(() => readTextWithin(root, 'src/link.ts')).toThrow(/resolves outside/);
  });

  it('allows a symlink that resolves inside the root', () => {
    symlinkSync(join(root, 'src', 'ok.ts'), join(root, 'src', 'alias.ts'));
    expect(readTextWithin(root, 'src/alias.ts')).toContain('export const ok');
  });
});

describe('snippet containment', () => {
  it('cannot read outside the root from a crafted database', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-snippet-'));
    const root = join(dir, 'repo');
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(dir, 'secret.ts'), 'SECRET=leak\n');
    const db = initDb(join(dir, 'crafted.db'));
    try {
      const insertFile = db.prepare(
        'INSERT INTO files (path, hash, mtime, size, language, parsed_at) VALUES (?, ?, 0, 0, ?, 0)'
      );
      const source = insertFile.run('src/a.ts', 'h1', 'typescript').lastInsertRowid as number;
      const symbol = db
        .prepare(
          `INSERT INTO symbols
             (file_id, name, kind, start_line, end_line, start_col, end_col, exported, complexity)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(source, 'target', 'function', 1, 1, 0, 6, 1, 0).lastInsertRowid as number;
      const outside = insertFile.run('../secret.ts', 'h2', 'typescript').lastInsertRowid as number;
      db.prepare(
        `INSERT INTO symbol_refs
           (file_id, from_symbol_id, name, kind, start_line, start_col, end_line, end_col,
            receiver, receiver_type, target_symbol_id, confidence)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(outside, null, 'target', 'call', 1, 0, 1, 6, null, null, symbol, 'exact');

      const result = explain(db, root, 'target', { includeSnippets: true, budgetTokens: 20_000 });
      expect(result).not.toBeNull();
      if (result === null || 'error' in result) throw new Error('expected an explain result');
      expect(result.usages.items.length).toBeGreaterThan(0);
      expect(result.usages.items[0]!.snippet).toBeUndefined();
      expect(JSON.stringify(result)).not.toContain('SECRET');
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
