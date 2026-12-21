import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initDb } from '../src/graph/db.js';
import { buildGraph } from '../src/graph/build.js';
import { getHealth } from '../src/health.js';
import type Database from 'better-sqlite3';

/**
 * The upgrade path (issues #8 and #16, and the release reviews that flagged it independently).
 *
 * The import classification is written when a file is parsed, and the incremental indexer skips
 * files whose hash is unchanged. So a store written by an older deepindex keeps the old verdicts
 * forever: an incremental `index` prints "indexed 0 files", re-classifies nothing, and the score
 * stays wrong — while `user_version` has already been bumped, so the store LOOKS migrated. On a
 * real repository that is `consistency` stuck near zero and a score below `repair_below`, which
 * makes sessionStart run the auto-repair pipeline on a repository that is fine.
 *
 * Invariants locked here:
 *   1. opening a store that a schema migration changed marks its stored classifications as stale;
 *   2. the next build re-parses every file once, whatever entry point triggered it, and says so;
 *   3. the marker is consumed, so the pass after that is incremental again;
 *   4. a fresh database is never forced through a pointless full pass.
 */
function repoWithExternalImport(): string {
  const dir = mkdtempSync(join(tmpdir(), 'deepindex-upgrade-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(
    join(dir, 'src', 'uses-fs.ts'),
    "import { readFileSync } from 'node:fs';\nexport function read(p: string) { return readFileSync(p, 'utf8'); }\n"
  );
  return dir;
}

/** Rewrites the import rows the way pre-#8 code wrote them, then drops the schema version. */
function ageTheStore(db: Database.Database): void {
  db.prepare('UPDATE imports SET resolved = 0, external = 0').run();
  db.pragma('user_version = 6');
}

describe('upgrading a store written by an older deepindex', () => {
  it('re-classifies stale imports on the next build, without --rebuild', async () => {
    const repo = repoWithExternalImport();
    const dbPath = join(repo, '.deepindex.db');
    try {
      const written = initDb(dbPath);
      await buildGraph(written, repo);
      ageTheStore(written);
      written.close();

      // Re-open through the migration path, then build incrementally — the hash cache is intact.
      const upgraded = initDb(dbPath);
      await buildGraph(upgraded, repo);

      const row = upgraded
        .prepare("SELECT resolved, external FROM imports WHERE source = 'node:fs'")
        .get() as { resolved: number; external: number };
      expect(row).toEqual({ resolved: 1, external: 1 });

      const health = getHealth(upgraded);
      expect(health.issues.filter((i) => i.type === 'broken_import')).toHaveLength(0);
      upgraded.close();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('marks the store stale exactly once, so the following build is incremental again', async () => {
    const repo = repoWithExternalImport();
    const dbPath = join(repo, '.deepindex.db');
    try {
      const written = initDb(dbPath);
      await buildGraph(written, repo);
      ageTheStore(written);
      written.close();

      const upgraded = initDb(dbPath);
      const forced = await buildGraph(upgraded, repo);
      expect(forced.fileCount).toBeGreaterThan(0);

      // The marker is consumed: nothing changed on disk, so this pass parses nothing.
      const incremental = await buildGraph(upgraded, repo);
      expect(incremental.fileCount).toBe(0);
      upgraded.close();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('does not force a pass on a brand-new database', async () => {
    const repo = repoWithExternalImport();
    try {
      const db = initDb(join(repo, '.deepindex.db'));
      const first = await buildGraph(db, repo);
      const second = await buildGraph(db, repo);
      expect(first.fileCount).toBeGreaterThan(0);
      expect(second.fileCount).toBe(0);
      db.close();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('keeps the reparse marker when the walk is empty', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'deepindex-empty-walk-'));
    const db = initDb(join(repo, '.deepindex.db'));
    try {
      db.prepare(
        "INSERT OR REPLACE INTO metadata (key, value) VALUES ('schema_reparse_required', '1')"
      ).run();
      await buildGraph(db, repo);
      const marker = db
        .prepare("SELECT value FROM metadata WHERE key = 'schema_reparse_required'")
        .get();
      expect(marker).toBeDefined();
    } finally {
      db.close();
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('migrates a v8 store through v9, v10 and v11, creating both binding tables and the symbol columns', async () => {
    const repo = repoWithExternalImport();
    const dbPath = join(repo, '.deepindex.db');
    try {
      const written = initDb(dbPath);
      await buildGraph(written, repo);
      // Simulate a store written before v9: the binding tables are absent.
      written.exec('DROP TABLE IF EXISTS local_bindings');
      written.exec('DROP TABLE IF EXISTS import_bindings');
      written.pragma('user_version = 8');
      written.close();

      const upgraded = initDb(dbPath);
      expect(upgraded.pragma('user_version', { simple: true })).toBe(12);

      const tables = (
        upgraded
          .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
          .all() as Array<{ name: string }>
      ).map((row) => row.name);
      expect(tables).toContain('local_bindings');
      expect(tables).toContain('import_bindings');

      const localCols = (upgraded.pragma('table_info(local_bindings)') as Array<{ name: string }>).map(
        (column) => column.name
      );
      expect(localCols).toEqual(
        expect.arrayContaining(['id', 'symbol_id', 'name', 'start_line', 'end_line'])
      );
      const importCols = (
        upgraded.pragma('table_info(import_bindings)') as Array<{ name: string }>
      ).map((column) => column.name);
      expect(importCols).toEqual(
        expect.arrayContaining(['id', 'file_id', 'local_name', 'target_file_id', 'imported_name'])
      );

      // The version bumps mark the store stale, so the next build re-parses and refills bindings.
      const forced = await buildGraph(upgraded, repo);
      expect(forced.fileCount).toBeGreaterThan(0);
      const bindings = upgraded.prepare('SELECT name FROM local_bindings').all() as Array<{
        name: string;
      }>;
      expect(bindings).toContainEqual({ name: 'p' });

      upgraded.close();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('migrates a v9 store through v10 and v11, adding symbol columns and re-parsing once', async () => {
    const repo = repoWithExternalImport();
    const dbPath = join(repo, '.deepindex.db');
    try {
      const written = initDb(dbPath);
      await buildGraph(written, repo);
      // Simulate a store written before v10: no column spans and no v10 values.
      written.exec('ALTER TABLE symbols DROP COLUMN start_col');
      written.exec('ALTER TABLE symbols DROP COLUMN end_col');
      written.pragma('user_version = 9');
      written.close();

      const upgraded = initDb(dbPath);
      expect(upgraded.pragma('user_version', { simple: true })).toBe(12);
      const symbolCols = (
        upgraded.pragma('table_info(symbols)') as Array<{ name: string }>
      ).map((column) => column.name);
      expect(symbolCols).toEqual(expect.arrayContaining(['start_col', 'end_col']));

      // The v10 bump marks the store stale, so the next build re-parses and fills the columns.
      const forced = await buildGraph(upgraded, repo);
      expect(forced.fileCount).toBeGreaterThan(0);
      const read = upgraded
        .prepare("SELECT start_col, end_col FROM symbols WHERE name = 'read'")
        .get() as { start_col: number; end_col: number };
      expect(read.end_col).toBeGreaterThan(read.start_col);

      // The marker is consumed: the following build is incremental again.
      const incremental = await buildGraph(upgraded, repo);
      expect(incremental.fileCount).toBe(0);

      // Reopening an already-migrated store changes nothing and forces no extra pass.
      upgraded.close();
      const reopened = initDb(dbPath);
      expect(reopened.pragma('user_version', { simple: true })).toBe(12);
      const stillIncremental = await buildGraph(reopened, repo);
      expect(stillIncremental.fileCount).toBe(0);
      const reopenedCols = (
        reopened.pragma('table_info(symbols)') as Array<{ name: string }>
      ).map((column) => column.name);
      expect(reopenedCols.filter((name) => name === 'start_col')).toHaveLength(1);
      expect(reopenedCols.filter((name) => name === 'end_col')).toHaveLength(1);
      reopened.close();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('forces one re-parse when a v9 store predates import binding extraction', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'deepindex-upgrade-'));
    const dbPath = join(repo, '.deepindex.db');
    try {
      mkdirSync(join(repo, 'src'), { recursive: true });
      writeFileSync(
        join(repo, 'src', 'lib.ts'),
        'export function helper() { return 1; }\n'
      );
      writeFileSync(
        join(repo, 'src', 'use.ts'),
        "import * as lib from './lib.js';\nexport function caller() { return lib.helper(); }\n"
      );

      const written = initDb(dbPath);
      await buildGraph(written, repo);
      // Simulate a store whose build predated import-binding extraction: the table is
      // empty and no backfill marker exists yet, without a schema version to signal it.
      written.exec('DELETE FROM import_bindings');
      written
        .prepare("DELETE FROM metadata WHERE key = 'import_bindings_extracted_at'")
        .run();
      expect(written.pragma('user_version', { simple: true })).toBe(12);
      written.close();

      const reopened = initDb(dbPath);
      const forced = await buildGraph(reopened, repo);
      expect(forced.fileCount).toBeGreaterThan(0);

      const rows = reopened
        .prepare('SELECT local_name, imported_name FROM import_bindings')
        .all() as Array<{ local_name: string; imported_name: string | null }>;
      expect(rows).toContainEqual({ local_name: 'lib', imported_name: null });

      // Backfill happens once: the marker is written and the next pass is incremental.
      const incremental = await buildGraph(reopened, repo);
      expect(incremental.fileCount).toBe(0);
      reopened.close();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('forces one re-parse when a v9 store predates the Go function-kind change', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'deepindex-upgrade-'));
    const dbPath = join(repo, '.deepindex.db');
    try {
      mkdirSync(join(repo, 'src'), { recursive: true });
      writeFileSync(
        join(repo, 'src', 'main.go'),
        'package main\n\ntype Service struct{}\n\nfunc Run() {}\n\nfunc caller(s Service) { s.Run() }\n'
      );

      const written = initDb(dbPath);
      await buildGraph(written, repo);
      // Simulate a store written before the kind change: the free function is stored as a
      // `method`, which the new Go receiver rule would treat as a genuine member.
      written
        .prepare("UPDATE symbols SET kind = 'method' WHERE name = 'Run'")
        .run();
      written
        .prepare("DELETE FROM metadata WHERE key = 'go_function_kind_reparsed_at'")
        .run();
      expect(written.pragma('user_version', { simple: true })).toBe(12);
      written.close();

      const reopened = initDb(dbPath);
      expect(reopened.pragma('user_version', { simple: true })).toBe(12);
      const forced = await buildGraph(reopened, repo);
      expect(forced.fileCount).toBeGreaterThan(0);

      const kind = (
        reopened.prepare("SELECT kind FROM symbols WHERE name = 'Run'").get() as {
          kind: string;
        }
      ).kind;
      expect(kind).toBe('function');

      // The marker is written, so the next pass is incremental again.
      const incremental = await buildGraph(reopened, repo);
      expect(incremental.fileCount).toBe(0);
      reopened.close();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('re-parses when the backfill marker is absent even though some bindings exist', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'deepindex-upgrade-'));
    const dbPath = join(repo, '.deepindex.db');
    try {
      mkdirSync(join(repo, 'src'), { recursive: true });
      writeFileSync(join(repo, 'src', 'lib.ts'), 'export function helper() { return 1; }\n');
      writeFileSync(
        join(repo, 'src', 'use.ts'),
        "import * as lib from './lib.js';\nexport function caller() { return lib.helper(); }\n"
      );

      const written = initDb(dbPath);
      await buildGraph(written, repo);
      const rows = (db: Database.Database): number =>
        (db.prepare('SELECT COUNT(*) AS c FROM import_bindings').get() as { c: number }).c;
      expect(rows(written)).toBeGreaterThan(0);

      // An interrupted backfill can leave rows behind. The marker, not the row count, is the
      // completion signal, so the next build must re-parse even with rows present.
      written.prepare("DELETE FROM metadata WHERE key = 'import_bindings_extracted_at'").run();
      written.close();

      const reopened = initDb(dbPath);
      const forced = await buildGraph(reopened, repo);
      expect(forced.fileCount).toBeGreaterThan(0);
      expect(rows(reopened)).toBeGreaterThan(0);

      const incremental = await buildGraph(reopened, repo);
      expect(incremental.fileCount).toBe(0);
      reopened.close();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('marks extraction complete for a repository with no namespace imports', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'deepindex-upgrade-'));
    try {
      mkdirSync(join(repo, 'src'), { recursive: true });
      writeFileSync(join(repo, 'src', 'lib.ts'), 'export function helper() { return 1; }\n');
      writeFileSync(
        join(repo, 'src', 'use.ts'),
        "import { helper } from './lib.js';\nexport function caller() { return helper(); }\n"
      );

      const db = initDb(join(repo, '.deepindex.db'));
      await buildGraph(db, repo);
      await buildGraph(db, repo);
      // The marker records that extraction ran, so an unchanged store must not re-parse even
      // though the import introduces only a named proof, not a namespace alias.
      const marker = db
        .prepare("SELECT value FROM metadata WHERE key = 'import_bindings_extracted_at'")
        .get();
      expect(marker).toBeDefined();
      const rows = db
        .prepare('SELECT local_name, imported_name FROM import_bindings')
        .all() as Array<{ local_name: string; imported_name: string | null }>;
      expect(rows).toEqual([{ local_name: 'helper', imported_name: 'helper' }]);
      const third = await buildGraph(db, repo);
      expect(third.fileCount).toBe(0);
      db.close();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('cascades import bindings when their source or target file is deleted', () => {
    const db = initDb(':memory:');
    try {
      const insertFile = db.prepare(
        "INSERT INTO files (path, hash, mtime, size) VALUES (?, 'h', 1, 1)"
      );
      const sourceId = Number(insertFile.run('source.ts').lastInsertRowid);
      const targetId = Number(insertFile.run('target.ts').lastInsertRowid);
      const insertBinding = db.prepare(
        `INSERT INTO import_bindings (file_id, local_name, target_file_id, imported_name)
         VALUES (?, 'lib', ?, NULL)`
      );
      const bindingCount = (): number =>
        (db.prepare('SELECT COUNT(*) AS c FROM import_bindings').get() as { c: number }).c;

      insertBinding.run(sourceId, targetId);
      expect(bindingCount()).toBe(1);
      db.prepare('DELETE FROM files WHERE id = ?').run(targetId);
      expect(bindingCount()).toBe(0);

      const newTarget = Number(insertFile.run('target2.ts').lastInsertRowid);
      insertBinding.run(sourceId, newTarget);
      expect(bindingCount()).toBe(1);
      db.prepare('DELETE FROM files WHERE id = ?').run(sourceId);
      expect(bindingCount()).toBe(0);
    } finally {
      db.close();
    }
  });

  it('cascades local bindings when their symbol or file is deleted', () => {
    const db = initDb(':memory:');
    try {
      db.prepare("INSERT INTO files (path, hash, mtime, size) VALUES ('a.ts', 'h', 1, 1)").run();
      const fileId = (db.prepare('SELECT id FROM files').get() as { id: number }).id;
      const insertSymbol = db.prepare(
        `INSERT INTO symbols (file_id, name, kind, start_line, end_line, exported)
         VALUES (?, ?, 'function', 0, 1, 1)`
      );
      const insertBinding = db.prepare(
        `INSERT INTO local_bindings
           (file_id, symbol_id, name, start_line, start_col, end_line, end_col,
            scope_start_line, scope_start_col, scope_end_line, scope_end_col)
         VALUES (?, ?, ?, 0, 0, 0, 0, 0, 0, 1, 0)`
      );
      const bindingCount = (): number =>
        (db.prepare('SELECT COUNT(*) AS c FROM local_bindings').get() as { c: number }).c;

      const symbolId = Number(insertSymbol.run(fileId, 'first').lastInsertRowid);
      insertBinding.run(fileId, symbolId, 'x');
      expect(bindingCount()).toBe(1);
      db.prepare('DELETE FROM symbols WHERE id = ?').run(symbolId);
      expect(bindingCount()).toBe(0);

      const secondId = Number(insertSymbol.run(fileId, 'second').lastInsertRowid);
      insertBinding.run(fileId, secondId, 'y');
      expect(bindingCount()).toBe(1);
      db.prepare('DELETE FROM files WHERE id = ?').run(fileId);
      expect(bindingCount()).toBe(0);
    } finally {
      db.close();
    }
  });
});

describe('graph_format marker', () => {
  const marker = (db: Database.Database): { version: number; setAt: number } | null => {
    const row = db
      .prepare("SELECT value FROM metadata WHERE key = 'graph_format'")
      .get() as { value: string } | undefined;
    if (!row) return null;
    const [version, setAt] = row.value.split('@').map(Number);
    return { version: version!, setAt: setAt! };
  };

  it('stamps the build that wrote the parsed rows, never older than parsed_at', async () => {
    const repo = repoWithExternalImport();
    try {
      const db = initDb(join(repo, '.deepindex.db'));
      await buildGraph(db, repo);
      const stamped = marker(db);
      expect(stamped?.version).toBe(12);
      const maxParsed = (
        db.prepare('SELECT MAX(parsed_at) AS max FROM files').get() as { max: number }
      ).max;
      expect(stamped!.setAt).toBeGreaterThanOrEqual(maxParsed);
      db.close();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('re-parses when a file was written after the marker', async () => {
    const repo = repoWithExternalImport();
    try {
      const db = initDb(join(repo, '.deepindex.db'));
      await buildGraph(db, repo);
      const first = marker(db)!;
      // Simulate an older binary that parsed a file after our marker was written.
      db.prepare('UPDATE files SET parsed_at = ?').run(first.setAt + 5000);

      const forced = await buildGraph(db, repo);
      expect(forced.fileCount).toBeGreaterThan(0);
      const maxParsed = (
        db.prepare('SELECT MAX(parsed_at) AS max FROM files').get() as { max: number }
      ).max;
      const restamped = marker(db)!;
      expect(restamped.setAt).toBeGreaterThanOrEqual(maxParsed);

      // The marker now covers every parsed row, so the next pass is incremental again.
      const incremental = await buildGraph(db, repo);
      expect(incremental.fileCount).toBe(0);
      db.close();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('re-parses a populated store that has no marker', async () => {
    const repo = repoWithExternalImport();
    try {
      const db = initDb(join(repo, '.deepindex.db'));
      await buildGraph(db, repo);
      db.prepare("DELETE FROM metadata WHERE key = 'graph_format'").run();

      const forced = await buildGraph(db, repo);
      expect(forced.fileCount).toBeGreaterThan(0);
      expect(marker(db)).not.toBeNull();
      db.close();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('does not stamp an empty walk', async () => {
    const repo = mkdtempSync(join(tmpdir(), 'deepindex-empty-marker-'));
    try {
      const db = initDb(join(repo, '.deepindex.db'));
      await buildGraph(db, repo);
      expect(marker(db)).toBeNull();
      db.close();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

describe('v12 reparse window with an incomplete walk', () => {
  const FILES = ['lib.ts', 'use.ts', 'f1.ts', 'f2.ts', 'f3.ts', 'f4.ts'];

  function makeShadowRepo(): { dir: string; dbPath: string } {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-partial-'));
    writeFileSync(join(dir, 'lib.ts'), 'export function helper() { return 1; }\n');
    writeFileSync(
      join(dir, 'use.ts'),
      "import { helper } from './lib.js';\n" +
        'export function f() { const helper = () => 1; return helper(); }\n'
    );
    for (let i = 1; i <= 4; i++) {
      writeFileSync(join(dir, `f${i}.ts`), `export function fn${i}() { return ${i}; }\n`);
    }
    return { dir, dbPath: join(dir, '.deepindex.db') };
  }

  function moveAside(dir: string, names: string[]): () => void {
    const aside = join(dir, '.aside');
    mkdirSync(aside, { recursive: true });
    for (const name of names) renameSync(join(dir, name), join(aside, name));
    return () => {
      for (const name of names) renameSync(join(aside, name), join(dir, name));
      rmSync(aside, { recursive: true, force: true });
    };
  }

  function shadowedCall(db: Database.Database, dbPath: string): { target: number | null; confidence: string } {
    const file = db.prepare('SELECT id FROM files WHERE path = ?').get('use.ts') as
      | { id: number }
      | undefined;
    expect(file, 'use.ts must still be indexed').toBeDefined();
    return db
      .prepare(
        `SELECT target_symbol_id AS target, confidence FROM symbol_refs
          WHERE file_id = ? AND name = 'helper' AND kind = 'call'`
      )
      .get(file!.id) as { target: number | null; confidence: string };
  }

  function marker(db: Database.Database, key: string): unknown {
    return db.prepare('SELECT value FROM metadata WHERE key = ?').get(key);
  }

  /** Build a healthy v12 store, then rewind it to v11 so the next open migrates. */
  async function agedStore(dbPath: string, dir: string): Promise<Database.Database> {
    const written = initDb(dbPath);
    await buildGraph(written, dir);
    expect(shadowedCall(written, dbPath)).toMatchObject({
      target: null,
      confidence: 'unresolved',
    });
    written.prepare("DELETE FROM metadata WHERE key = 'graph_format'").run();
    written.pragma('user_version = 11');
    written.close();
    return initDb(dbPath);
  }

  it('keeps the reparse pending and does not resolve during a partial walk', async () => {
    const { dir, dbPath } = makeShadowRepo();
    try {
      const db = await agedStore(dbPath, dir);
      const restore = moveAside(dir, ['lib.ts', 'use.ts', 'f2.ts', 'f3.ts', 'f4.ts']);
      try {
        await buildGraph(db, dir);
      } finally {
        restore();
      }

      // The missed files keep their old rows, but local bindings were not refilled. Resolving
      // here would rewrite the shadowed call as exact and consume the marker.
      expect(shadowedCall(db, dbPath)).toMatchObject({
        target: null,
        confidence: 'unresolved',
      });
      expect(marker(db, 'schema_reparse_required')).toBeDefined();
      expect(marker(db, 'graph_format')).toBeUndefined();

      // A complete retry refills the bindings, resolves, and clears the marker.
      await buildGraph(db, dir);
      expect(shadowedCall(db, dbPath)).toMatchObject({
        target: null,
        confidence: 'unresolved',
      });
      const useFile = db.prepare('SELECT id FROM files WHERE path = ?').get('use.ts') as {
        id: number;
      };
      expect(
        (
          db.prepare('SELECT COUNT(*) AS c FROM local_bindings WHERE file_id = ?').get(useFile.id) as {
            c: number;
          }
        ).c
      ).toBeGreaterThan(0);
      expect(marker(db, 'schema_reparse_required')).toBeUndefined();
      expect(marker(db, 'graph_format')).toBeDefined();
      const incremental = await buildGraph(db, dir);
      expect(incremental.fileCount).toBe(0);
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the reparse pending when the walk is empty', async () => {
    const { dir, dbPath } = makeShadowRepo();
    try {
      const db = await agedStore(dbPath, dir);
      const restore = moveAside(dir, FILES);
      try {
        await buildGraph(db, dir);
      } finally {
        restore();
      }

      expect(shadowedCall(db, dbPath)).toMatchObject({
        target: null,
        confidence: 'unresolved',
      });
      expect(marker(db, 'schema_reparse_required')).toBeDefined();
      expect(marker(db, 'graph_format')).toBeUndefined();

      await buildGraph(db, dir);
      expect(shadowedCall(db, dbPath)).toMatchObject({
        target: null,
        confidence: 'unresolved',
      });
      expect(marker(db, 'schema_reparse_required')).toBeUndefined();
      expect(marker(db, 'graph_format')).toBeDefined();
      db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('schema migration build paths', () => {
  const marker = (db: Database.Database, key: string): unknown =>
    db.prepare('SELECT value FROM metadata WHERE key = ?').get(key);

  it.each([7, 8, 9, 10, 11])(
    'forces one full build from a v%s store, then goes incremental',
    async (version) => {
      const repo = repoWithExternalImport();
      const dbPath = join(repo, '.deepindex.db');
      try {
        const written = initDb(dbPath);
        await buildGraph(written, repo);
        if (version < 8) {
          written.exec('DROP INDEX IF EXISTS idx_edges_unique');
          written.exec('DROP TABLE IF EXISTS symbol_refs');
          written.exec('DROP TABLE IF EXISTS symbol_fingerprints');
        }
        if (version < 9) {
          written.exec('DROP TABLE IF EXISTS local_bindings');
          written.exec('DROP TABLE IF EXISTS import_bindings');
        }
        if (version < 10) {
          written.exec('ALTER TABLE symbols DROP COLUMN start_col');
          written.exec('ALTER TABLE symbols DROP COLUMN end_col');
        }
        written.prepare("DELETE FROM metadata WHERE key = 'graph_format'").run();
        written.pragma(`user_version = ${version}`);
        written.close();

        const upgraded = initDb(dbPath);
        expect(upgraded.pragma('user_version', { simple: true })).toBe(12);
        const forced = await buildGraph(upgraded, repo);
        expect(forced.fileCount).toBeGreaterThan(0);
        const bindings = upgraded.prepare('SELECT COUNT(*) AS c FROM local_bindings').get() as {
          c: number;
        };
        expect(bindings.c).toBeGreaterThan(0);
        expect(marker(upgraded, 'graph_format')).toBeDefined();

        const incremental = await buildGraph(upgraded, repo);
        expect(incremental.fileCount).toBe(0);
        upgraded.close();
      } finally {
        rmSync(repo, { recursive: true, force: true });
      }
    }
  );

  it('recovers from a downgraded store with zero spans, no fingerprints, missing refs and no marker', async () => {
    const repo = repoWithExternalImport();
    const dbPath = join(repo, '.deepindex.db');
    try {
      const written = initDb(dbPath);
      await buildGraph(written, repo);
      written.exec('UPDATE symbols SET start_col = 0, end_col = 0');
      written.exec('DELETE FROM symbol_fingerprints');
      written.exec('DELETE FROM symbol_refs WHERE id IN (SELECT id FROM symbol_refs LIMIT 1)');
      written.prepare("DELETE FROM metadata WHERE key = 'graph_format'").run();
      written.pragma('user_version = 11');
      written.close();

      const recovered = initDb(dbPath);
      const forced = await buildGraph(recovered, repo);
      expect(forced.fileCount).toBeGreaterThan(0);
      const read = recovered
        .prepare("SELECT start_col, end_col FROM symbols WHERE name = 'read'")
        .get() as { start_col: number; end_col: number };
      expect(read.end_col).toBeGreaterThan(read.start_col);
      expect(
        (recovered.prepare('SELECT COUNT(*) AS c FROM symbol_fingerprints').get() as { c: number }).c
      ).toBeGreaterThan(0);
      expect(
        (recovered.prepare('SELECT COUNT(*) AS c FROM symbol_refs').get() as { c: number }).c
      ).toBeGreaterThan(0);
      expect(marker(recovered, 'graph_format')).toBeDefined();

      const incremental = await buildGraph(recovered, repo);
      expect(incremental.fileCount).toBe(0);
      recovered.close();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
