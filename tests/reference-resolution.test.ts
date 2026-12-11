import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { initDb, closeDb } from '../src/graph/db.js';
import { buildGraph } from '../src/graph/build.js';
import { resolveReferences } from '../src/graph/reference-graph.js';
import type Database from 'better-sqlite3';

interface Repo {
  db: Database.Database;
  dir: string;
  write(relPath: string, source: string): void;
  fileId(path: string): number;
  symbolId(path: string, name: string): number;
  ref(path: string, name: string): { id: number; target: number | null; confidence: string };
  callEdges(from: number): Array<{ to: number; kind: string }>;
}

let cleanup: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanup.splice(0)) fn();
});

async function makeRepo(files: Record<string, string>): Promise<Repo> {
  const dir = mkdtempSync(join(tmpdir(), 'deepindex-resolution-'));
  const db = initDb(join(dir, 'test.db'));
  cleanup.push(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  const repo: Repo = {
    db,
    dir,
    write(relPath, source) {
      const full = join(dir, relPath);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, source);
    },
    fileId(path) {
      const row = db.prepare('SELECT id FROM files WHERE path = ?').get(path) as
        | { id: number }
        | undefined;
      expect(row, `file ${path}`).toBeDefined();
      return row!.id;
    },
    symbolId(path, name) {
      const row = db
        .prepare('SELECT id FROM symbols WHERE file_id = ? AND name = ?')
        .get(repo.fileId(path), name) as { id: number } | undefined;
      expect(row, `symbol ${name} in ${path}`).toBeDefined();
      return row!.id;
    },
    ref(path, name) {
      const row = db
        .prepare(
          `SELECT id, target_symbol_id AS target, confidence
             FROM symbol_refs WHERE file_id = ? AND name = ?
            ORDER BY id LIMIT 1`
        )
        .get(repo.fileId(path), name) as
        | { id: number; target: number | null; confidence: string }
        | undefined;
      expect(row, `ref ${name} in ${path}`).toBeDefined();
      return row!;
    },
    callEdges(from) {
      return db
        .prepare(
          `SELECT to_symbol_id AS "to", kind FROM edges
            WHERE from_symbol_id = ? AND kind IN ('calls', 'extends', 'implements')`
        )
        .all(from) as Array<{ to: number; kind: string }>;
    },
  };

  for (const [relPath, source] of Object.entries(files)) repo.write(relPath, source);
  await buildGraph(db, dir);
  return repo;
}

/** The first `symbol_refs` row for `name` in `path`, in id order. */
describe('deterministic reference resolution', () => {
  it('resolves an imported call exactly and emits a calls edge', async () => {
    const repo = await makeRepo({
      'a.ts': 'export function helper(x: number) { return x + 1; }\n',
      'b.ts':
        "import { helper } from './a.js';\n" +
        'export function caller() { return helper(1); }\n',
    });

    const helper = repo.symbolId('a.ts', 'helper');
    const caller = repo.symbolId('b.ts', 'caller');
    const ref = repo.ref('b.ts', 'helper');

    expect(ref.target).toBe(helper);
    expect(ref.confidence).toBe('exact');
    expect(repo.callEdges(caller)).toContainEqual({ to: helper, kind: 'calls' });
  });

  it('resolves a same-file call exactly', async () => {
    const repo = await makeRepo({
      'a.ts': [
        'export function helper() { return 1; }',
        'export function caller() { return helper(); }',
      ].join('\n'),
    });

    const helper = repo.symbolId('a.ts', 'helper');
    const caller = repo.symbolId('a.ts', 'caller');
    const ref = repo.ref('a.ts', 'helper');

    expect(ref.target).toBe(helper);
    expect(ref.confidence).toBe('exact');
    expect(repo.callEdges(caller)).toContainEqual({ to: helper, kind: 'calls' });
  });

  it('picks the imported definition when two files export the same name', async () => {
    const repo = await makeRepo({
      'a.ts': 'export function helper() { return 1; }\n',
      'c.ts': 'export function helper() { return 2; }\n',
      'b.ts':
        "import { helper } from './c.js';\n" +
        'export function caller() { return helper(); }\n',
    });

    const imported = repo.symbolId('c.ts', 'helper');
    const other = repo.symbolId('a.ts', 'helper');
    const ref = repo.ref('b.ts', 'helper');

    expect(ref.target).toBe(imported);
    expect(ref.target).not.toBe(other);
    expect(ref.confidence).toBe('exact');
  });

  it('leaves an ambiguous call unresolved when the file imports neither definition', async () => {
    const repo = await makeRepo({
      'a.ts': 'export function helper() { return 1; }\n',
      'c.ts': 'export function helper() { return 2; }\n',
      'b.ts': 'export function caller() { return helper(); }\n',
    });

    const caller = repo.symbolId('b.ts', 'caller');
    const ref = repo.ref('b.ts', 'helper');

    expect(ref.target).toBeNull();
    expect(ref.confidence).toBe('unresolved');
    expect(repo.callEdges(caller).filter((e) => e.kind === 'calls')).toHaveLength(0);
  });

  it('resolves a unique global name heuristically without an import', async () => {
    const repo = await makeRepo({
      'a.ts': 'export function uniqueName() { return 1; }\n',
      'b.ts': 'export function caller() { return uniqueName(); }\n',
    });

    const target = repo.symbolId('a.ts', 'uniqueName');
    const ref = repo.ref('b.ts', 'uniqueName');

    expect(ref.target).toBe(target);
    expect(ref.confidence).toBe('heuristic');
  });

  it('resolves a method through the receiver type heuristically', async () => {
    const repo = await makeRepo({
      'lib.ts': 'export class Service {\n  run() { return 1; }\n}\n',
      'use.ts':
        "import { Service } from './lib.js';\n" +
        'export function f(s: Service) { return s.run(); }\n',
    });

    const method = repo.symbolId('lib.ts', 'run');
    const caller = repo.symbolId('use.ts', 'f');
    const ref = repo.ref('use.ts', 'run');

    expect(ref.target).toBe(method);
    expect(ref.confidence).toBe('heuristic');
    expect(repo.callEdges(caller)).toContainEqual({ to: method, kind: 'calls' });
  });

  it('emits extends and implements edges', async () => {
    const repo = await makeRepo({
      'a.ts': [
        'export class Base {}',
        'export interface IFace {}',
        'export class Derived extends Base {}',
        'export class Impl implements IFace {}',
      ].join('\n'),
    });

    const base = repo.symbolId('a.ts', 'Base');
    const iface = repo.symbolId('a.ts', 'IFace');
    const derived = repo.symbolId('a.ts', 'Derived');
    const impl = repo.symbolId('a.ts', 'Impl');

    expect(repo.callEdges(derived)).toContainEqual({ to: base, kind: 'extends' });
    expect(repo.callEdges(impl)).toContainEqual({ to: iface, kind: 'implements' });
  });

  it('emits a calls edge for a construction', async () => {
    const repo = await makeRepo({
      'lib.ts': 'export class Service {}\n',
      'b.ts':
        "import { Service } from './lib.js';\n" +
        'export function make() { return new Service(); }\n',
    });

    const service = repo.symbolId('lib.ts', 'Service');
    const make = repo.symbolId('b.ts', 'make');

    expect(repo.ref('b.ts', 'Service').target).toBe(service);
    expect(repo.callEdges(make)).toContainEqual({ to: service, kind: 'calls' });
  });

  it('is idempotent across rebuilds: edge counts do not grow', async () => {
    const repo = await makeRepo({
      'a.ts': 'export function helper() { return 1; }\n',
      'b.ts':
        "import { helper } from './a.js';\n" +
        'export function caller() { return helper(); }\n',
    });

    const edgeCount = (): number =>
      (repo.db.prepare('SELECT COUNT(*) AS c FROM edges').get() as { c: number }).c;
    const before = edgeCount();
    await buildGraph(repo.db, repo.dir);
    expect(edgeCount()).toBe(before);
  });

  it('re-resolves an unchanged ref when a definition appears later', async () => {
    const repo = await makeRepo({
      'a.ts': 'export function caller() { return later(); }\n',
    });

    expect(repo.ref('a.ts', 'later').confidence).toBe('unresolved');

    repo.write('later.ts', 'export function later() { return 1; }\n');
    await buildGraph(repo.db, repo.dir);

    const later = repo.symbolId('later.ts', 'later');
    const caller = repo.symbolId('a.ts', 'caller');
    const ref = repo.ref('a.ts', 'later');

    expect(ref.target).toBe(later);
    expect(['exact', 'heuristic']).toContain(ref.confidence);
    expect(repo.callEdges(caller)).toContainEqual({ to: later, kind: 'calls' });
  });

  it('returns counts that sum to the number of refs', async () => {
    const repo = await makeRepo({
      'a.ts': [
        'export function helper() { return 1; }',
        'export function caller() {',
        '  helper();',
        '  missing();',
        '}',
      ].join('\n'),
    });

    const counts = resolveReferences(repo.db);
    const total = (repo.db.prepare('SELECT COUNT(*) AS c FROM symbol_refs').get() as { c: number })
      .c;
    expect(counts.exact + counts.heuristic + counts.unresolved).toBe(total);
    expect(counts.exact).toBeGreaterThanOrEqual(1);
    expect(counts.unresolved).toBeGreaterThanOrEqual(1);
  });
});
