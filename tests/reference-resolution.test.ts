import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { initDb } from '../src/graph/db.js';
import { buildGraph } from '../src/graph/build.js';
import { buildReferenceEdges, resolveReferences } from '../src/graph/reference-graph.js';
import { getDependencies, getDependents } from '../src/graph/symbol-graph.js';
import { callers, findSymbols, resolveSymbolTarget, symbolContext } from '../src/graph/query.js';
import type Database from 'better-sqlite3';

interface Repo {
  db: Database.Database;
  dir: string;
  write(relPath: string, source: string): void;
  fileId(path: string): number;
  symbolId(path: string, name: string): number;
  ref(path: string, name: string): { id: number; target: number | null; confidence: string };
  callEdges(from: number): Array<{ to: number; kind: string }>;
  referenceEdgeCount(): number;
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
    referenceEdgeCount() {
      return (
        db
          .prepare(
            `SELECT COUNT(*) AS c FROM edges
              WHERE kind IN ('calls', 'extends', 'implements')`
          )
          .get() as { c: number }
      ).c;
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

  it('extracts and resolves plain and type references on a fresh single-pass build', async () => {
    const repo = await makeRepo({
      'a.ts': [
        'export interface Widget { value: number; }',
        'export function helper() { return 1; }',
      ].join('\n'),
      'b.ts': [
        "import { Widget } from './a.js';",
        'export function f(w: Widget) { return helper; }',
      ].join('\n'),
    });

    const widget = repo.symbolId('a.ts', 'Widget');
    const helper = repo.symbolId('a.ts', 'helper');
    const typeRef = repo.ref('b.ts', 'Widget');
    const plainRef = repo.ref('b.ts', 'helper');

    expect(typeRef.target).toBe(widget);
    expect(['exact', 'heuristic']).toContain(typeRef.confidence);
    expect(plainRef.target).toBe(helper);
    expect(['exact', 'heuristic']).toContain(plainRef.confidence);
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

  it('leaves union, intersection, generic and array receivers unresolved', async () => {
    const repo = await makeRepo({
      'types.ts': [
        'export class A { render() { return 1; } }',
        'export class B { render() { return 2; } }',
        'export function useUnion(x: A | B) { return x.render(); }',
        'export function useIntersection(x: A & B) { return x.render(); }',
        'export function useGeneric(x: Array<A>) { return x.render(); }',
        'export function useArray(x: A[]) { return x.render(); }',
      ].join('\n'),
    });

    const rows = repo.db
      .prepare(
        "SELECT target_symbol_id AS target, confidence FROM symbol_refs WHERE name = 'render' AND kind = 'call' ORDER BY id"
      )
      .all() as Array<{ target: number | null; confidence: string }>;

    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect(row.target).toBeNull();
      expect(row.confidence).toBe('unresolved');
    }
    for (const name of ['useUnion', 'useIntersection', 'useGeneric', 'useArray']) {
      const caller = repo.symbolId('types.ts', name);
      expect(repo.callEdges(caller).filter((edge) => edge.kind === 'calls')).toHaveLength(0);
    }
  });

  it('leaves a member call with an unknown receiver type unresolved', async () => {
    const repo = await makeRepo({
      'types.ts': [
        'export function render() { return 0; }',
        'export function caller(target) { return target.render(); }',
      ].join('\n'),
    });

    expect(repo.ref('types.ts', 'render')).toMatchObject({
      target: null,
      confidence: 'unresolved',
    });
  });

  it('resolves this.method() to the enclosing class', async () => {
    const repo = await makeRepo({
      'a.ts': [
        'export class A {',
        '  render() { return 1; }',
        '  other() { return this.render(); }',
        '}',
      ].join('\n'),
    });

    const method = repo.symbolId('a.ts', 'render');
    const other = repo.symbolId('a.ts', 'other');
    const ref = repo.ref('a.ts', 'render');

    expect(ref.target).toBe(method);
    expect(ref.confidence).toBe('heuristic');
    expect(repo.callEdges(other)).toContainEqual({ to: method, kind: 'calls' });
  });

  it('resolves self.method() to the enclosing class', async () => {
    const repo = await makeRepo({
      'a.py': [
        'class A:',
        '    def render(self):',
        '        return 1',
        '    def other(self):',
        '        return self.render()',
      ].join('\n'),
    });

    const method = repo.symbolId('a.py', 'render');
    const other = repo.symbolId('a.py', 'other');
    const ref = repo.ref('a.py', 'render');

    expect(ref.target).toBe(method);
    expect(ref.confidence).toBe('heuristic');
    expect(repo.callEdges(other)).toContainEqual({ to: method, kind: 'calls' });
  });

  it('leaves an untyped non-this receiver unresolved', async () => {
    const repo = await makeRepo({
      'a.ts': [
        'export class A { render() { return 1; } }',
        'export function f(o: any) { return o.render(); }',
      ].join('\n'),
    });

    const caller = repo.symbolId('a.ts', 'f');
    const ref = repo.ref('a.ts', 'render');

    expect(ref.target).toBeNull();
    expect(ref.confidence).toBe('unresolved');
    expect(repo.callEdges(caller).filter((edge) => edge.kind === 'calls')).toHaveLength(0);
  });

  it('still resolves a qualified simple receiver type', async () => {
    const repo = await makeRepo({
      'types.ts': [
        'export class A { render() { return 1; } }',
        'export function useQualified(x: ns.A) { return x.render(); }',
      ].join('\n'),
    });

    // The receiver rule binds the member access to `A.render`; the qualified type
    // name still normalizes to the `A` type symbol it belongs to.
    const render = repo.symbolId('types.ts', 'render');
    expect(repo.ref('types.ts', 'render')).toMatchObject({ target: render, confidence: 'heuristic' });
  });

  // Namespace/package-qualified calls resolve through the import binding recorded for the
  // receiver. The unique exported member of the imported file is `exact`; a missing or
  // ambiguous member stays unresolved rather than falling through to name matching.
  it('resolves a TS namespace-qualified call exactly', async () => {
    const repo = await makeRepo({
      'lib.ts': 'export function helper() { return 1; }\n',
      'use.ts':
        "import * as lib from './lib.js';\n" +
        'export function caller() { return lib.helper(); }\n',
    });

    const helper = repo.symbolId('lib.ts', 'helper');
    expect(repo.ref('use.ts', 'helper')).toMatchObject({
      target: helper,
      confidence: 'exact',
    });
    const caller = repo.symbolId('use.ts', 'caller');
    expect(repo.callEdges(caller)).toContainEqual({ to: helper, kind: 'calls' });
  });

  it('resolves a Python module-qualified call exactly', async () => {
    const repo = await makeRepo({
      'lib.py': 'def helper():\n    return 1\n',
      'use.py': 'import lib\n\n\ndef caller():\n    return lib.helper()\n',
    });

    const helper = repo.symbolId('lib.py', 'helper');
    expect(repo.ref('use.py', 'helper')).toMatchObject({
      target: helper,
      confidence: 'exact',
    });
    const caller = repo.symbolId('use.py', 'caller');
    expect(repo.callEdges(caller)).toContainEqual({ to: helper, kind: 'calls' });
  });

  it('resolves a Rust module-qualified call exactly', async () => {
    const repo = await makeRepo({
      'use/lib.rs': 'pub fn helper() -> i32 { 1 }\n',
      'use.rs': 'mod lib;\n\nfn caller() -> i32 { lib::helper() }\n',
    });

    const helper = repo.symbolId('use/lib.rs', 'helper');
    expect(repo.ref('use.rs', 'helper')).toMatchObject({
      target: helper,
      confidence: 'exact',
    });
    const caller = repo.symbolId('use.rs', 'caller');
    expect(repo.callEdges(caller)).toContainEqual({ to: helper, kind: 'calls' });
  });

  it('resolves a Rust aliased module call exactly', async () => {
    const repo = await makeRepo({
      'use/lib.rs': 'pub fn helper() -> i32 { 1 }\n',
      'use.rs': 'use self::lib as l;\n\nfn caller() -> i32 { l::helper() }\n',
    });

    const helper = repo.symbolId('use/lib.rs', 'helper');
    expect(repo.ref('use.rs', 'helper')).toMatchObject({
      target: helper,
      confidence: 'exact',
    });
    const caller = repo.symbolId('use.rs', 'caller');
    expect(repo.callEdges(caller)).toContainEqual({ to: helper, kind: 'calls' });
  });

  it('leaves a namespace call unresolved when the imported file has no such member', async () => {
    const repo = await makeRepo({
      'lib.ts': 'export function other() { return 1; }\n',
      'use.ts':
        "import * as lib from './lib.js';\n" +
        'export function caller() { return lib.helper(); }\n',
    });

    expect(repo.ref('use.ts', 'helper')).toMatchObject({
      target: null,
      confidence: 'unresolved',
    });
    const caller = repo.symbolId('use.ts', 'caller');
    expect(repo.callEdges(caller).filter((edge) => edge.kind === 'calls')).toHaveLength(0);
  });

  it('leaves a namespace call unresolved when the member is ambiguous', async () => {
    const repo = await makeRepo({
      'lib.py': 'def helper():\n    return 1\n\n\ndef helper():\n    return 2\n',
      'use.py': 'import lib\n\n\ndef caller():\n    return lib.helper()\n',
    });

    expect(repo.ref('use.py', 'helper')).toMatchObject({
      target: null,
      confidence: 'unresolved',
    });
    const caller = repo.symbolId('use.py', 'caller');
    expect(repo.callEdges(caller).filter((edge) => edge.kind === 'calls')).toHaveLength(0);
  });

  it('leaves a namespace call unresolved when a parameter shadows the alias', async () => {
    const repo = await makeRepo({
      'lib.ts': 'export function helper() { return 1; }\n',
      'use.ts':
        "import * as lib from './lib.js';\n" +
        // Intentionally untyped: an annotation would set receiverType and take the
        // type-receiver branch, leaving the alias/shadow guard untested.
        'export function caller(lib) { return lib.helper(); }\n',
    });

    expect(repo.ref('use.ts', 'helper')).toMatchObject({
      target: null,
      confidence: 'unresolved',
    });
    const caller = repo.symbolId('use.ts', 'caller');
    expect(repo.callEdges(caller).filter((edge) => edge.kind === 'calls')).toHaveLength(0);
  });

  it('leaves a default-import member unresolved', async () => {
    const repo = await makeRepo({
      'lib.ts': 'export function helper() { return 1; }\n',
      'use.ts':
        "import def from './lib.js';\n" +
        'export function caller() { return def.helper(); }\n',
    });

    // A default import binds one export, not the module; member lookup through it must not
    // bind to an unrelated named export of the target file.
    expect(repo.ref('use.ts', 'helper')).toMatchObject({
      target: null,
      confidence: 'unresolved',
    });
  });

  it('resolves a Python aliased module import exactly', async () => {
    const repo = await makeRepo({
      'pkg/mod.py': 'def helper():\n    return 1\n',
      'use.py': 'import pkg.mod as m\n\n\ndef caller():\n    return m.helper()\n',
    });

    const helper = repo.symbolId('pkg/mod.py', 'helper');
    expect(repo.ref('use.py', 'helper')).toMatchObject({
      target: helper,
      confidence: 'exact',
    });
  });

  it('leaves a namespace call unresolved when one alias names two targets', async () => {
    const repo = await makeRepo({
      'a.ts': 'export function helper() { return 1; }\n',
      'b.ts': 'export function helper() { return 2; }\n',
      'use.ts': [
        "import * as lib from './a.js';",
        "import * as lib from './b.js';",
        'export function caller() { return lib.helper(); }',
      ].join('\n'),
    });

    expect(repo.ref('use.ts', 'helper')).toMatchObject({
      target: null,
      confidence: 'unresolved',
    });
  });

  it('leaves a Rust item import unresolved as a module alias', async () => {
    const repo = await makeRepo({
      'src/models.rs': [
        'pub struct User;',
        'pub fn new() -> i32 { 0 }',
      ].join('\n'),
      'src/use.rs': [
        'use crate::models::User;',
        'use crate::models::User as U;',
        'fn caller() -> i32 { User::new() + U::new() }',
      ].join('\n'),
    });

    // `User`/`U` name an item inside models.rs, not the module itself; binding them as a
    // module alias would turn `User::new()` into an exact call to models.rs's free `new`.
    const refs = repo.db
      .prepare(
        `SELECT target_symbol_id AS target, confidence
           FROM symbol_refs WHERE file_id = ? AND name = 'new'`
      )
      .all(repo.fileId('src/use.rs')) as Array<{ target: number | null; confidence: string }>;
    expect(refs.length).toBeGreaterThan(0);
    expect(refs.every((ref) => ref.target === null && ref.confidence === 'unresolved')).toBe(true);
  });

  it('resolves an unaliased Rust module use exactly', async () => {
    const repo = await makeRepo({
      'src/use/lib.rs': 'pub fn helper() -> i32 { 1 }\n',
      'src/use.rs': 'use self::lib;\n\nfn caller() -> i32 { lib::helper() }\n',
    });

    const helper = repo.symbolId('src/use/lib.rs', 'helper');
    expect(repo.ref('src/use.rs', 'helper')).toMatchObject({
      target: helper,
      confidence: 'exact',
    });
  });

  it('records import bindings for namespace, default, Python and Rust aliases', async () => {
    const repo = await makeRepo({
      'ns.ts': 'export function helper() { return 1; }\n',
      'def.ts': 'export function helper() { return 1; }\n',
      'lib.py': 'def helper():\n    return 1\n',
      'use/lib.rs': 'pub fn helper() -> i32 { 1 }\n',
      'use.ts': [
        "import * as ns from './ns.js';",
        "import def from './def.js';",
        'export function caller() { return ns.helper() + def.helper(); }',
      ].join('\n'),
      'use.py': 'import lib\n',
      'use.rs': 'use self::lib as l;\n',
    });

    const rows = (path: string): Array<{ local_name: string; imported_name: string | null; target: string }> =>
      repo.db
        .prepare(
          `SELECT ib.local_name, ib.imported_name, tf.path AS target
             FROM import_bindings ib
             JOIN files tf ON tf.id = ib.target_file_id
            WHERE ib.file_id = ?
            ORDER BY ib.local_name`
        )
        .all(repo.fileId(path)) as Array<{ local_name: string; imported_name: string | null; target: string }>;

    expect(rows('use.ts')).toEqual([
      { local_name: 'def', imported_name: 'default', target: 'def.ts' },
      { local_name: 'ns', imported_name: null, target: 'ns.ts' },
    ]);
    expect(rows('use.py')).toEqual([{ local_name: 'lib', imported_name: null, target: 'lib.py' }]);
    expect(rows('use.rs')).toEqual([
      { local_name: 'l', imported_name: null, target: 'use/lib.rs' },
    ]);
  });

  it('prunes stale import bindings when the import is removed', async () => {
    const repo = await makeRepo({
      'lib.ts': 'export function helper() { return 1; }\n',
      'use.ts':
        "import * as lib from './lib.js';\n" +
        'export function caller() { return lib.helper(); }\n',
    });
    const bindings = (): number =>
      (
        repo.db
          .prepare('SELECT COUNT(*) AS c FROM import_bindings WHERE file_id = ?')
          .get(repo.fileId('use.ts')) as { c: number }
      ).c;
    expect(bindings()).toBe(1);

    repo.write('use.ts', "import { helper } from './lib.js';\nexport function caller() { return helper(); }\n");
    await buildGraph(repo.db, repo.dir);
    // The namespace alias is gone; the named import records exactly the name it introduces.
    const rows = repo.db
      .prepare(
        'SELECT local_name, imported_name FROM import_bindings WHERE file_id = ?'
      )
      .all(repo.fileId('use.ts')) as Array<{ local_name: string; imported_name: string | null }>;
    expect(rows).toEqual([{ local_name: 'helper', imported_name: 'helper' }]);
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

  it('matches names case-sensitively, never binding a local Helper to a helper call', async () => {
    const repo = await makeRepo({
      'a.ts': 'export function helper() { return 1; }\n',
      'b.ts': [
        "import { helper } from './a.js';",
        'export function Helper() { return 0; }',
        'export function caller() { return helper(); }',
      ].join('\n'),
    });

    const imported = repo.symbolId('a.ts', 'helper');
    const local = repo.symbolId('b.ts', 'Helper');
    const ref = repo.ref('b.ts', 'helper');

    expect(ref.target).toBe(imported);
    expect(ref.target).not.toBe(local);
    expect(ref.confidence).toBe('exact');
  });

  it('prefers the receiver-typed member over same-named free functions', async () => {
    const repo = await makeRepo({
      'lib.ts': [
        'export function run() { return 0; }',
        'export class Service {',
        '  run() { return 1; }',
        '}',
      ].join('\n'),
      'use.ts': [
        "import { Service } from './lib.js';",
        'export function run() { return 2; }',
        'export function f(s: Service) { return s.run(); }',
      ].join('\n'),
    });

    const libId = repo.fileId('lib.ts');
    const service = repo.db
      .prepare('SELECT id, start_line, end_line FROM symbols WHERE file_id = ? AND name = ?')
      .get(libId, 'Service') as { id: number; start_line: number; end_line: number };
    const runs = repo.db
      .prepare('SELECT id, start_line, end_line FROM symbols WHERE file_id = ? AND name = ? ORDER BY id')
      .all(libId, 'run') as Array<{ id: number; start_line: number; end_line: number }>;
    const serviceRun = runs.find(
      (row) => row.start_line >= service.start_line && row.end_line <= service.end_line
    )!;
    const freeRun = runs.find((row) => row.id !== serviceRun.id)!;
    const useRun = repo.symbolId('use.ts', 'run');

    const ref = repo.ref('use.ts', 'run');
    expect(ref.target).toBe(serviceRun.id);
    expect(ref.target).not.toBe(freeRun.id);
    expect(ref.target).not.toBe(useRun);
    expect(ref.confidence).toBe('heuristic');
  });

  it('leaves an ambiguous receiver-typed member unresolved rather than binding a free function', async () => {
    const repo = await makeRepo({
      'lib.ts': 'export class Service {}\n',
      'free.ts': 'export function run() { return 0; }\n',
      'use.ts': [
        "import { Service } from './lib.js';",
        "import { run } from './free.js';",
        'export function f(s: Service) { return s.run(); }',
      ].join('\n'),
    });

    const caller = repo.symbolId('use.ts', 'f');
    const ref = repo.ref('use.ts', 'run');

    // `Service` has no `run`, so the receiver rule cannot uniquely name the member.
    // The imported free `run` must not capture the member access.
    expect(ref.target).toBeNull();
    expect(ref.confidence).toBe('unresolved');
    expect(repo.callEdges(caller).filter((edge) => edge.kind === 'calls')).toHaveLength(0);
  });

  it('does not resolve a receiver call to a local declared inside another method', async () => {
    const repo = await makeRepo({
      'a.ts': [
        'export class A {',
        '  other() {',
        '    const localRun = () => 1;',
        '    return localRun();',
        '  }',
        '  call(a: A) {',
        '    return a.localRun();',
        '  }',
        '}',
      ].join('\n'),
    });

    // `localRun` is a local of `other`, not a member of `A`; a direct-member-only
    // lookup must leave `a.localRun()` unresolved rather than bind it by span.
    const receiverRef = repo.db
      .prepare(
        `SELECT target_symbol_id AS target, confidence
           FROM symbol_refs
          WHERE file_id = ? AND name = 'localRun' AND receiver IS NOT NULL`
      )
      .get(repo.fileId('a.ts')) as { target: number | null; confidence: string };

    expect(receiverRef.target).toBeNull();
    expect(receiverRef.confidence).toBe('unresolved');
  });

  it('keeps a one-line class local out of receiver resolution', async () => {
    const repo = await makeRepo({
      'a.ts':
        'export class A { m() { const run = () => 1; return run(); } test(a: A) { return a.run(); } }\n',
    });

    // Every declaration shares row 0, so line-only containment would treat the local
    // `run` inside `m` as a direct member of `A`. Columns must keep it out.
    const receiverRef = repo.db
      .prepare(
        `SELECT target_symbol_id AS target, confidence
           FROM symbol_refs
          WHERE file_id = ? AND name = 'run' AND receiver IS NOT NULL`
      )
      .get(repo.fileId('a.ts')) as { target: number | null; confidence: string };

    expect(receiverRef.target).toBeNull();
    expect(receiverRef.confidence).toBe('unresolved');
  });

  it('never claims exact for a local reached from outside its scope', async () => {
    const repo = await makeRepo({
      'a.ts':
        'export class A { m() { const localRun = () => 1; return localRun(); } other() { return localRun(); } test(a: A) { return a.localRun(); } }\n',
    });

    const local = repo.symbolId('a.ts', 'localRun');
    const bareCalls = repo.db
      .prepare(
        `SELECT target_symbol_id AS target, confidence FROM symbol_refs
          WHERE file_id = ? AND name = 'localRun' AND receiver IS NULL ORDER BY id`
      )
      .all(repo.fileId('a.ts')) as Array<{ target: number | null; confidence: string }>;
    // The in-scope call is shadowed by the local binding (v12: the binding's scope is the
    // method body, so it no longer leaks to the sibling method). The out-of-scope call must
    // not be claimed exact: the local's binding scope does not contain it. It stays a
    // same-name heuristic, which is the documented limitation (a caller can see it is a
    // guess), where it used to be reported as certainty.
    expect(bareCalls).toHaveLength(2);
    expect(bareCalls[0]).toMatchObject({ target: null, confidence: 'unresolved' });
    expect(bareCalls[1]).toMatchObject({ target: local, confidence: 'heuristic' });
    expect(bareCalls[1]!.confidence).not.toBe('exact');

    // A receiver access is not a bare call: `localRun` is not a member of `A`.
    const receiverRef = repo.db
      .prepare(
        `SELECT target_symbol_id AS target, confidence
           FROM symbol_refs
          WHERE file_id = ? AND name = 'localRun' AND receiver IS NOT NULL`
      )
      .get(repo.fileId('a.ts')) as { target: number | null; confidence: string };
    expect(receiverRef).toMatchObject({ target: null, confidence: 'unresolved' });
  });

  it('keeps same-line sibling classes each owning their own direct method', async () => {
    const repo = await makeRepo({
      'a.ts':
        'export class First { run() { return 1; } } export class Second { run() { return 2; } }\n',
    });

    const runs = repo.db
      .prepare("SELECT id FROM symbols WHERE file_id = ? AND name = 'run' ORDER BY start_col ASC")
      .all(repo.fileId('a.ts')) as Array<{ id: number }>;
    expect(runs).toHaveLength(2);

    // With line-only containment both `run` methods sit inside both class spans, so the
    // dotted target would be ambiguous. Columns make each class own its own method.
    const first = resolveSymbolTarget(repo.db, 'First.run');
    const second = resolveSymbolTarget(repo.db, 'Second.run');
    expect(first.kind).toBe('symbol');
    expect(second.kind).toBe('symbol');
    if (first.kind !== 'symbol' || second.kind !== 'symbol') return;
    expect(first.symbol.id).toBe(runs[0]!.id);
    expect(second.symbol.id).toBe(runs[1]!.id);
  });

  it('still resolves a real direct method on a one-line class', async () => {
    const repo = await makeRepo({
      'a.ts': 'export class A { run() { return 1; } test(a: A) { return a.run(); } }\n',
    });

    const run = repo.symbolId('a.ts', 'run');
    const ref = repo.ref('a.ts', 'run');
    expect(ref.target).toBe(run);
    expect(ref.confidence).toBe('heuristic');
  });

  it('does not grant an exact binding across incompatible kinds', async () => {
    const repo = await makeRepo({
      'a.ts': 'export interface helper { value: number; }\n',
      'c.ts': 'export function helper() { return 1; }\n',
      'b.ts':
        "import { helper } from './a.js';\n" +
        'export function caller() { return helper(); }\n',
    });

    const ref = repo.ref('b.ts', 'helper');
    expect(ref.target).toBeNull();
    expect(ref.confidence).toBe('unresolved');
  });

  it('keeps getDependents import-only by default and exposes calls on request', async () => {
    const repo = await makeRepo({
      'a.ts': [
        'export function helper() { return 1; }',
        'export function caller() { return helper(); }',
      ].join('\n'),
    });

    const helper = repo.symbolId('a.ts', 'helper');
    const caller = repo.symbolId('a.ts', 'caller');

    expect(getDependents(repo.db, helper, 1)).toEqual([]);
    expect(getDependents(repo.db, helper, 1, ['calls'])).toContain(caller);
    expect(getDependencies(repo.db, caller, 1)).toEqual([]);
    expect(getDependencies(repo.db, caller, 1, ['calls'])).toContain(helper);
  });

  it('is idempotent when buildReferenceEdges is called directly', async () => {
    const repo = await makeRepo({
      'a.ts': [
        'export function helper() { return 1; }',
        'export function caller() { return helper(); }',
      ].join('\n'),
    });

    const before = repo.referenceEdgeCount();
    expect(before).toBe(1);
    expect(buildReferenceEdges(repo.db)).toBe(before);
    expect(repo.referenceEdgeCount()).toBe(before);
    expect(buildReferenceEdges(repo.db)).toBe(before);
    expect(repo.referenceEdgeCount()).toBe(before);
  });

  it('removes the edge when a resolved ref is cleared to NULL', async () => {
    const repo = await makeRepo({
      'a.ts': [
        'export function helper() { return 1; }',
        'export function caller() { return helper(); }',
      ].join('\n'),
    });
    expect(repo.referenceEdgeCount()).toBe(1);

    repo.db
      .prepare(
        `UPDATE symbol_refs SET target_symbol_id = NULL, confidence = 'unresolved'
          WHERE name = 'helper' AND kind = 'call'`
      )
      .run();

    expect(buildReferenceEdges(repo.db)).toBe(0);
    expect(repo.referenceEdgeCount()).toBe(0);
  });

  it('resets a previously resolved ref to unresolved when the definition goes away', async () => {
    const repo = await makeRepo({
      'a.ts': 'export function helper() { return 1; }\n',
      'b.ts':
        "import { helper } from './a.js';\n" +
        'export function caller() { return helper(); }\n',
    });
    expect(repo.ref('b.ts', 'helper').confidence).toBe('exact');
    expect(repo.referenceEdgeCount()).toBe(1);

    // `helper` disappears from the imported file. A same-named definition elsewhere must not
    // be picked up: the named import is proof only for what its target file still declares.
    repo.write('a.ts', 'export const other = 1;\n');
    repo.write('c.ts', 'export function helper() { return 2; }\n');
    await buildGraph(repo.db, repo.dir);

    const ref = repo.ref('b.ts', 'helper');
    expect(ref.target).toBeNull();
    expect(ref.confidence).toBe('unresolved');
    expect(repo.referenceEdgeCount()).toBe(0);
  });

  it('emits no edge for reference, type or decorator occurrences', async () => {
    const repo = await makeRepo({
      'a.ts': [
        'export class Widget {}',
        'export function use(w: Widget) { return w; }',
      ].join('\n'),
    });
    const fileId = repo.fileId('a.ts');
    const use = repo.symbolId('a.ts', 'use');
    const widget = repo.symbolId('a.ts', 'Widget');

    const insert = repo.db.prepare(
      `INSERT INTO symbol_refs
         (file_id, from_symbol_id, name, kind, start_line, start_col, end_line, end_col,
          receiver, receiver_type, target_symbol_id, confidence)
       VALUES (?, ?, 'Widget', ?, 2, 18, 2, 24, NULL, NULL, ?, 'exact')`
    );
    for (const kind of ['reference', 'type', 'decorator']) {
      insert.run(fileId, use, kind, widget);
    }

    expect(buildReferenceEdges(repo.db)).toBe(0);
    expect(repo.referenceEdgeCount()).toBe(0);
  });

  it('never emits a self-edge for a recursive call', async () => {
    const repo = await makeRepo({
      'a.ts': 'export function recur() { return recur(); }\n',
    });
    const recur = repo.symbolId('a.ts', 'recur');

    expect(repo.ref('a.ts', 'recur').target).toBe(recur);
    const self = repo.db
      .prepare('SELECT COUNT(*) AS c FROM edges WHERE from_symbol_id = ? AND to_symbol_id = ?')
      .get(recur, recur) as { c: number };
    expect(self.c).toBe(0);
    expect(repo.referenceEdgeCount()).toBe(0);
  });

  it('excludes a recursive function’s self-reference from its callers', async () => {
    const repo = await makeRepo({
      'a.ts': 'export function recur() { return recur(); }\n',
    });
    const recur = repo.symbolId('a.ts', 'recur');
    expect(repo.ref('a.ts', 'recur').target).toBe(recur);

    const page = callers(repo.db, 'recur');
    expect(page.total).toBe(0);
    expect(page.items).toEqual([]);
  });

  it('binds a free call to the imported function, not a same-named class method', async () => {
    const repo = await makeRepo({
      'impl.ts': 'export class Widget { render() { return 1; } }\n',
      'free.ts': 'export function render() { return 0; }\n',
      'use-free.ts': [
        "import { Widget } from './impl.js';",
        "import { render } from './free.js';",
        'export function caller() { return render(); }',
      ].join('\n'),
      'use-receiver.ts': [
        "import { Widget } from './impl.js';",
        'export function receiver(w: Widget) { return w.render(); }',
      ].join('\n'),
    });

    const freeRender = repo.symbolId('free.ts', 'render');
    const widgetRender = repo.symbolId('impl.ts', 'render');

    expect(repo.ref('use-free.ts', 'render')).toMatchObject({
      target: freeRender,
      confidence: 'exact',
    });
    expect(repo.ref('use-receiver.ts', 'render')).toMatchObject({
      target: widgetRender,
      confidence: 'heuristic',
    });
  });

  it('leaves a free call unresolved when only a class method shares the name', async () => {
    const repo = await makeRepo({
      'impl.ts': 'export class Widget { render() { return 1; } }\n',
      'use.ts': [
        "import { Widget } from './impl.js';",
        'export function caller() { return render(); }',
      ].join('\n'),
    });

    expect(repo.ref('use.ts', 'render')).toMatchObject({
      target: null,
      confidence: 'unresolved',
    });
  });

  it('resolves a module-level function beside a class exactly', async () => {
    const repo = await makeRepo({
      'same.ts': [
        'export class A { render() { return 1; } }',
        'export function render() { return 0; }',
        'export function caller() { return render(); }',
      ].join('\n'),
    });

    expect(repo.ref('same.ts', 'render')).toMatchObject({ confidence: 'exact' });
    expect(repo.ref('same.ts', 'render').target).not.toBeNull();
  });

  // Direct members are excluded from module-level name matching, but deeper
  // locals (declared inside a method) are not members of the type and must stay
  // resolvable: a TS local helper, a Python nested def, a Kotlin local function.
  it('resolves a TS local helper declared inside a class method', async () => {
    const repo = await makeRepo({
      'a.ts': [
        'export class A {',
        '  caller() {',
        '    function helper() { return 1; }',
        '    return helper();',
        '  }',
        '}',
      ].join('\n'),
    });

    const helper = repo.symbolId('a.ts', 'helper');
    expect(repo.ref('a.ts', 'helper')).toMatchObject({ target: helper, confidence: 'exact' });
  });

  it('resolves a Python nested def inside a method', async () => {
    const repo = await makeRepo({
      'a.py': [
        'class A:',
        '    def caller(self):',
        '        def helper():',
        '            return 1',
        '        return helper()',
      ].join('\n'),
    });

    const helper = repo.symbolId('a.py', 'helper');
    expect(repo.ref('a.py', 'helper')).toMatchObject({ target: helper, confidence: 'exact' });
  });

  // C#/Kotlin/Ruby/Scala resolve a bare call inside a type member to that
  // type's direct member (implicit `this`). The member is still excluded from
  // module-level name matching, so a free call elsewhere cannot bind to it.
  it('resolves a C# implicit-this call to a direct member', async () => {
    const repo = await makeRepo({
      'a.cs': ['class A {', '  void m() {}', '  void caller() { m(); }', '}'].join('\n'),
    });

    const m = repo.symbolId('a.cs', 'm');
    const caller = repo.symbolId('a.cs', 'caller');
    expect(repo.ref('a.cs', 'm')).toMatchObject({ target: m, confidence: 'heuristic' });
    expect(repo.callEdges(caller)).toContainEqual({ to: m, kind: 'calls' });
  });

  it('resolves an implicit-this call in Kotlin', async () => {
    const repo = await makeRepo({
      'a.kt': [
        'class A {',
        '  fun m() = 1',
        '  fun caller() = m()',
        '}',
      ].join('\n'),
    });

    const m = repo.symbolId('a.kt', 'm');
    expect(repo.ref('a.kt', 'm')).toMatchObject({ target: m, confidence: 'heuristic' });
  });

  it('resolves a Java implicit-this call to a direct member (C5)', async () => {
    const repo = await makeRepo({
      'A.java': [
        'public class A {',
        '  void helper() {}',
        '  void caller() { helper(); }',
        '}',
      ].join('\n'),
    });

    const helper = repo.symbolId('A.java', 'helper');
    const caller = repo.symbolId('A.java', 'caller');
    expect(repo.ref('A.java', 'helper')).toMatchObject({
      target: helper,
      confidence: 'heuristic',
    });
    expect(repo.callEdges(caller)).toContainEqual({ to: helper, kind: 'calls' });
  });

  it('resolves a C++ implicit-this call to an in-class member', async () => {
    const repo = await makeRepo({
      'a.cpp': ['class A {', ' public:', '  void helper() {}', '  void caller() { helper(); }', '};'].join(
        '\n'
      ),
    });

    const helper = repo.symbolId('a.cpp', 'helper');
    expect(repo.ref('a.cpp', 'helper')).toMatchObject({
      target: helper,
      confidence: 'heuristic',
    });
  });

  it('resolves a Swift implicit-this call to a direct member', async () => {
    const repo = await makeRepo({
      'a.swift': [
        'class A {',
        '  func helper() {}',
        '  func caller() { helper() }',
        '}',
      ].join('\n'),
    });

    const helper = repo.symbolId('a.swift', 'helper');
    expect(repo.ref('a.swift', 'helper')).toMatchObject({
      target: helper,
      confidence: 'heuristic',
    });
  });

  it('keeps a nested/inner type resolvable', async () => {
    const repo = await makeRepo({
      'a.cs': [
        'class Outer {',
        '  class Inner {}',
        '  void caller() { var x = new Inner(); }',
        '}',
      ].join('\n'),
    });

    const inner = repo.symbolId('a.cs', 'Inner');
    expect(repo.ref('a.cs', 'Inner')).toMatchObject({ target: inner, confidence: 'exact' });
  });

  // Rust declares methods outside the struct's span, inside `impl` blocks. A
  // receiverless free call must not bind to an impl method, but a `self` call
  // reaches a method declared in any impl block for the same type.
  it('does not bind a Rust free call to an impl method', async () => {
    const repo = await makeRepo({
      'a.rs': [
        'struct Renderer;',
        'impl Renderer {',
        '  fn render(&self) {}',
        '}',
        'fn caller() { render(); }',
      ].join('\n'),
    });

    // The method stays in the symbol index; only the free-call binding is gone.
    expect(repo.symbolId('a.rs', 'render')).toBeGreaterThan(0);
    expect(repo.ref('a.rs', 'render')).toMatchObject({ target: null, confidence: 'unresolved' });
  });

  it('resolves a Rust self call to a method in its own impl block', async () => {
    const repo = await makeRepo({
      'a.rs': [
        'struct Service;',
        'impl Service {',
        '  fn render(&self) {}',
        '  fn caller(&self) { self.render(); }',
        '}',
      ].join('\n'),
    });

    const render = repo.symbolId('a.rs', 'render');
    expect(repo.ref('a.rs', 'render')).toMatchObject({ target: render, confidence: 'heuristic' });
  });

  it('resolves a Rust self call through a separate impl block', async () => {
    const repo = await makeRepo({
      'a.rs': [
        'struct Renderer;',
        'impl Renderer { fn render(&self) {} }',
        'impl Renderer { fn caller(&self) { self.render(); } }',
      ].join('\n'),
    });

    const render = repo.symbolId('a.rs', 'render');
    expect(repo.ref('a.rs', 'render')).toMatchObject({ target: render, confidence: 'heuristic' });
  });

  // Construction/JSX final members now record their qualifier as `receiver`; the import
  // binding rule resolves the imported file's member exactly, even when a same-named local
  // class exists in the importing file.
  it('resolves a namespaced construction exactly', async () => {
    const repo = await makeRepo({
      'lib.ts': 'export class Widget {}\n',
      'use.ts': [
        "import * as lib from './lib.js';",
        'export class Widget {}',
        'export function make() { return new lib.Widget(); }',
      ].join('\n'),
    });

    const imported = repo.symbolId('lib.ts', 'Widget');
    expect(repo.ref('use.ts', 'Widget')).toMatchObject({
      target: imported,
      confidence: 'exact',
    });
  });

  it('resolves a namespaced JSX member exactly', async () => {
    const repo = await makeRepo({
      'lib.js': 'export class Widget {}\n',
      'use.jsx': [
        "import * as lib from './lib.js';",
        'export class Widget {}',
        'export function View() { return <lib.Widget />; }',
      ].join('\n'),
    });

    const imported = repo.symbolId('lib.js', 'Widget');
    expect(repo.ref('use.jsx', 'Widget')).toMatchObject({
      target: imported,
      confidence: 'exact',
    });
  });

  it('leaves a parameter-shadowed call unresolved instead of binding the function', async () => {
    const repo = await makeRepo({
      'a.ts': [
        'export function shadowFn() { return 1; }',
        'export function caller(shadowFn) { return shadowFn(); }',
      ].join('\n'),
    });

    const caller = repo.symbolId('a.ts', 'caller');
    expect(repo.ref('a.ts', 'shadowFn')).toMatchObject({
      target: null,
      confidence: 'unresolved',
    });
    expect(repo.callEdges(caller).filter((edge) => edge.kind === 'calls')).toHaveLength(0);

    // The parameter is recorded as a binding of the enclosing function.
    const bindings = repo.db
      .prepare('SELECT name FROM local_bindings WHERE symbol_id = ?')
      .all(caller) as Array<{ name: string }>;
    expect(bindings).toContainEqual({ name: 'shadowFn' });
  });

  it('leaves a call to a local const that shadows a function unresolved', async () => {
    const repo = await makeRepo({
      'a.ts': [
        'export function helper() { return 1; }',
        'export function caller() {',
        '  const helper = () => 2;',
        '  return helper();',
        '}',
      ].join('\n'),
    });

    const caller = repo.symbolId('a.ts', 'caller');
    expect(repo.ref('a.ts', 'helper')).toMatchObject({
      target: null,
      confidence: 'unresolved',
    });
    expect(repo.callEdges(caller).filter((edge) => edge.kind === 'calls')).toHaveLength(0);
  });

  it('still resolves a call when the parameter shadows no definition', async () => {
    const repo = await makeRepo({
      'a.ts': [
        'export function helper(value) { return value; }',
        'export function caller(input) { return helper(input); }',
      ].join('\n'),
    });

    const helper = repo.symbolId('a.ts', 'helper');
    const caller = repo.symbolId('a.ts', 'caller');
    expect(repo.ref('a.ts', 'helper')).toMatchObject({
      target: helper,
      confidence: 'exact',
    });
    expect(repo.callEdges(caller)).toContainEqual({ to: helper, kind: 'calls' });
  });

  it('attributes a binding to the declaration that owns it when two share a line', async () => {
    const repo = await makeRepo({
      'a.ts': [
        'export function shadowFn() { return 1; }',
        'export function first(shadowFn) { return shadowFn(); } export function second() { return shadowFn(); }',
      ].join('\n'),
    });

    const shadowFn = repo.symbolId('a.ts', 'shadowFn');
    const first = repo.symbolId('a.ts', 'first');
    const second = repo.symbolId('a.ts', 'second');
    const refs = repo.db
      .prepare(
        `SELECT from_symbol_id AS "from", target_symbol_id AS target, confidence
           FROM symbol_refs WHERE name = 'shadowFn' ORDER BY id`
      )
      .all() as Array<{ from: number; target: number | null; confidence: string }>;

    // `shadowFn()` inside `first` is its parameter; the one inside `second` (no
    // parameter) is the module-level function.
    expect(refs.find((row) => row.from === first)).toMatchObject({
      target: null,
      confidence: 'unresolved',
    });
    expect(refs.find((row) => row.from === second)).toMatchObject({
      target: shadowFn,
      confidence: 'exact',
    });
  });

  it('leaves a call shadowed by a Go grouped parameter unresolved', async () => {
    const repo = await makeRepo({
      'main.go': [
        'package main',
        '',
        'func helper() {}',
        '',
        'func caller(a, helper int) { helper() }',
        '',
      ].join('\n'),
    });

    const caller = repo.symbolId('main.go', 'caller');
    const callRef = repo.db
      .prepare(
        `SELECT target_symbol_id AS target, confidence FROM symbol_refs
          WHERE file_id = ? AND name = 'helper' AND kind = 'call'`
      )
      .get(repo.fileId('main.go'));
    expect(callRef).toMatchObject({ target: null, confidence: 'unresolved' });
    expect(repo.callEdges(caller).filter((edge) => edge.kind === 'calls')).toHaveLength(0);
  });

  it('leaves a call shadowed by a Go range variable unresolved', async () => {
    const repo = await makeRepo({
      'main.go': [
        'package main',
        '',
        'func helper() {}',
        '',
        'func caller(xs []int) {',
        '\tfor _, helper := range xs {',
        '\t\thelper()',
        '\t}',
        '}',
        '',
      ].join('\n'),
    });

    const caller = repo.symbolId('main.go', 'caller');
    const callRef = repo.db
      .prepare(
        `SELECT target_symbol_id AS target, confidence FROM symbol_refs
          WHERE file_id = ? AND name = 'helper' AND kind = 'call'`
      )
      .get(repo.fileId('main.go'));
    expect(callRef).toMatchObject({ target: null, confidence: 'unresolved' });
    expect(repo.callEdges(caller).filter((edge) => edge.kind === 'calls')).toHaveLength(0);
  });

  it('leaves a JS function parameter that shadows a module function unresolved', async () => {
    const repo = await makeRepo({
      'a.js': [
        'export function shadowFn() { return 1; }',
        'export function caller(shadowFn) { return shadowFn(); }',
      ].join('\n'),
    });

    const caller = repo.symbolId('a.js', 'caller');
    expect(repo.ref('a.js', 'shadowFn')).toMatchObject({
      target: null,
      confidence: 'unresolved',
    });
    // The parameter declaration is a binding, not an occurrence: only the call remains.
    const count = repo.db
      .prepare("SELECT COUNT(*) AS c FROM symbol_refs WHERE name = 'shadowFn'")
      .get() as { c: number };
    expect(count.c).toBe(1);
    expect(repo.callEdges(caller).filter((edge) => edge.kind === 'calls')).toHaveLength(0);

    const bindings = repo.db
      .prepare('SELECT name FROM local_bindings WHERE symbol_id = ?')
      .all(caller) as Array<{ name: string }>;
    expect(bindings).toContainEqual({ name: 'shadowFn' });
  });

  it('leaves JS/JSX arrow parameters that shadow a module function unresolved', async () => {
    for (const ext of ['.js', '.jsx']) {
      const repo = await makeRepo({
        [`a${ext}`]: [
          'export function shadowFn() { return 1; }',
          'export const paren = (shadowFn) => shadowFn();',
          'export const bare = shadowFn => shadowFn();',
        ].join('\n'),
      });

      const rows = repo.db
        .prepare(
          "SELECT target_symbol_id AS target, confidence FROM symbol_refs WHERE name = 'shadowFn'"
        )
        .all() as Array<{ target: number | null; confidence: string }>;
      // Only the two calls are occurrences; both see their own arrow parameter.
      expect(rows, ext).toHaveLength(2);
      expect(
        rows.every((row) => row.target === null && row.confidence === 'unresolved'),
        ext
      ).toBe(true);
    }
  });

  it('scopes a callback parameter to the callback, not its enclosing function', async () => {
    const repo = await makeRepo({
      'a.ts': [
        'export function helper() { return 1; }',
        'export function outer(cb) {',
        '  [cb].map((helper) => helper());',
        '  return helper();',
        '}',
      ].join('\n'),
    });

    const helper = repo.symbolId('a.ts', 'helper');
    const refs = repo.db
      .prepare(
        `SELECT target_symbol_id AS target, confidence FROM symbol_refs
          WHERE file_id = ? AND name = 'helper' AND kind = 'call' ORDER BY id`
      )
      .all(repo.fileId('a.ts')) as Array<{ target: number | null; confidence: string }>;

    expect(refs).toHaveLength(2);
    // Inside the callback the parameter shadows the module function...
    expect(refs[0]).toMatchObject({ target: null, confidence: 'unresolved' });
    // ...but the sibling call in the enclosing function is outside that scope.
    expect(refs[1]).toMatchObject({ target: helper, confidence: 'exact' });

    // The persisted binding carries its arrow scope, not the enclosing symbol's span.
    const binding = repo.db
      .prepare(
        `SELECT symbol_id, scope_start_line, scope_end_line FROM local_bindings
          WHERE file_id = ? AND name = 'helper'`
      )
      .get(repo.fileId('a.ts')) as {
      symbol_id: number | null;
      scope_start_line: number;
      scope_end_line: number;
    };
    expect(binding.scope_start_line).toBe(2);
    expect(binding.scope_end_line).toBe(2);
  });

  it('lets a symbol-less top-level callback parameter shadow only the callback', async () => {
    const repo = await makeRepo({
      'a.ts': [
        'export function helper() { return 1; }',
        '(helper) => helper();',
        'export function caller() { return helper(); }',
      ].join('\n'),
    });

    const helper = repo.symbolId('a.ts', 'helper');
    const refs = repo.db
      .prepare(
        `SELECT target_symbol_id AS target, confidence FROM symbol_refs
          WHERE file_id = ? AND name = 'helper' AND kind = 'call' ORDER BY id`
      )
      .all(repo.fileId('a.ts')) as Array<{ target: number | null; confidence: string }>;
    expect(refs).toHaveLength(2);
    expect(refs[0]).toMatchObject({ target: null, confidence: 'unresolved' });
    expect(refs[1]).toMatchObject({ target: helper, confidence: 'exact' });

    const binding = repo.db
      .prepare(
        `SELECT symbol_id, scope_start_line, scope_end_line FROM local_bindings
          WHERE file_id = ? AND name = 'helper'`
      )
      .get(repo.fileId('a.ts')) as {
      symbol_id: number | null;
      scope_start_line: number;
      scope_end_line: number;
    };
    expect(binding.symbol_id).toBeNull();
    expect(binding.scope_start_line).toBe(1);
    expect(binding.scope_end_line).toBe(1);
  });

  it('ends a block-scoped const shadow at the block boundary', async () => {
    const repo = await makeRepo({
      'a.ts': [
        'export function helper() { return 1; }',
        'export function caller(flag) {',
        '  if (flag) { const helper = () => 2; }',
        '  return helper();',
        '}',
      ].join('\n'),
    });

    const helper = repo.symbolId('a.ts', 'helper');
    expect(repo.ref('a.ts', 'helper')).toMatchObject({ target: helper, confidence: 'exact' });
  });

  it('keeps a var binding shadowing the whole function', async () => {
    const repo = await makeRepo({
      'a.ts': [
        'export function helper() { return 1; }',
        'export function caller(flag) {',
        '  if (flag) { var helper = 2; }',
        '  return helper();',
        '}',
      ].join('\n'),
    });

    expect(repo.ref('a.ts', 'helper')).toMatchObject({
      target: null,
      confidence: 'unresolved',
    });
  });

  it('scopes a Python assignment to its function, not the if-block', async () => {
    const repo = await makeRepo({
      'lib.py': 'def helper():\n    return 1\n',
      'use.py': [
        'from lib import helper',
        '',
        '',
        'def f(cond):',
        '    if cond:',
        '        helper = 2',
        '    return helper()',
      ].join('\n'),
    });

    // The named import is proof of an exact cross-file target; only the local assignment
    // (function-scoped) may keep the call from binding to it.
    const call = repo.db
      .prepare(
        `SELECT target_symbol_id AS target, confidence FROM symbol_refs
          WHERE file_id = ? AND name = 'helper' AND kind = 'call'`
      )
      .get(repo.fileId('use.py')) as { target: number | null; confidence: string };
    expect(call).toMatchObject({ target: null, confidence: 'unresolved' });
  });

  it('scopes a Python with-as target to its function', async () => {
    const repo = await makeRepo({
      'lib.py': 'def helper():\n    return 1\n',
      'use.py': [
        'from lib import helper',
        '',
        '',
        'def f(fh):',
        '    with open(fh) as helper:',
        '        pass',
        '    return helper()',
      ].join('\n'),
    });

    const call = repo.db
      .prepare(
        `SELECT target_symbol_id AS target, confidence FROM symbol_refs
          WHERE file_id = ? AND name = 'helper' AND kind = 'call'`
      )
      .get(repo.fileId('use.py')) as { target: number | null; confidence: string };
    expect(call).toMatchObject({ target: null, confidence: 'unresolved' });
  });

  it('scopes a Ruby if-body assignment to its method', async () => {
    const repo = await makeRepo({
      'lib.rb': 'def helper\n  1\nend\n',
      'use.rb': [
        "require_relative './lib'",
        '',
        'def f(cond)',
        '  if cond',
        '    helper = 2',
        '  end',
        '  helper()',
        'end',
      ].join('\n'),
    });

    const call = repo.db
      .prepare(
        `SELECT target_symbol_id AS target, confidence FROM symbol_refs
          WHERE file_id = ? AND name = 'helper' AND kind = 'call'`
      )
      .get(repo.fileId('use.rb')) as { target: number | null; confidence: string };
    expect(call).toMatchObject({ target: null, confidence: 'unresolved' });
  });

  it('scopes a Python class attribute to the class body', async () => {
    const repo = await makeRepo({
      'a.py': [
        'def helper():',
        '    return 1',
        '',
        'class A:',
        '    helper = 2',
        '',
        '',
        'def f():',
        '    return helper()',
      ].join('\n'),
    });

    const helper = repo.symbolId('a.py', 'helper');
    const call = repo.db
      .prepare(
        `SELECT target_symbol_id AS target, confidence FROM symbol_refs
          WHERE file_id = ? AND name = 'helper' AND kind = 'call'`
      )
      .get(repo.fileId('a.py')) as { target: number | null; confidence: string };
    expect(call).toMatchObject({ target: helper, confidence: 'exact' });
  });

  it('scopes a Ruby class attribute to the class body', async () => {
    const repo = await makeRepo({
      'a.rb': [
        'def helper',
        '  1',
        'end',
        '',
        'class A',
        '  helper = 2',
        'end',
        '',
        'def f',
        '  helper()',
        'end',
      ].join('\n'),
    });

    const helper = repo.symbolId('a.rb', 'helper');
    const call = repo.db
      .prepare(
        `SELECT target_symbol_id AS target, confidence FROM symbol_refs
          WHERE file_id = ? AND name = 'helper' AND kind = 'call'`
      )
      .get(repo.fileId('a.rb')) as { target: number | null; confidence: string };
    expect(call).toMatchObject({ target: helper, confidence: 'exact' });
  });

  it('leaves calls shadowed by Rust for/if-let/match bindings unresolved', async () => {
    const repo = await makeRepo({
      'a.rs': [
        'pub fn item() {}',
        'pub fn found() {}',
        'pub fn other() {}',
        'pub fn caller(xs: Vec<i32>, opt: Option<i32>) {',
        '    for item in xs { item(); }',
        '    if let Some(found) = opt { found(); }',
        '    match opt { Some(other) => other(), None => 0 };',
        '}',
      ].join('\n'),
    });

    const caller = repo.symbolId('a.rs', 'caller');
    const rows = repo.db
      .prepare(
        `SELECT target_symbol_id AS target, confidence FROM symbol_refs
          WHERE name IN ('item', 'found', 'other') AND kind = 'call'`
      )
      .all() as Array<{ target: number | null; confidence: string }>;
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row).toMatchObject({ target: null, confidence: 'unresolved' });
    }
    expect(repo.callEdges(caller).filter((edge) => edge.kind === 'calls')).toHaveLength(0);
  });

  it('leaves a call in a Rust match-arm body shadowed by the arm binding unresolved', async () => {
    const repo = await makeRepo({
      'a.rs': [
        'pub fn item() {}',
        'pub fn caller(opt: Option<i32>) {',
        '    match opt {',
        '        Some(item) => { item(); }',
        '        None => {}',
        '    }',
        '}',
      ].join('\n'),
    });

    const rows = repo.db
      .prepare(
        `SELECT target_symbol_id AS target, confidence FROM symbol_refs
          WHERE name = 'item' AND kind = 'call'`
      )
      .all() as Array<{ target: number | null; confidence: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ target: null, confidence: 'unresolved' });
  });

  it('leaves calls shadowed by nested Rust fn/closure and shorthand pattern bindings unresolved', async () => {
    const repo = await makeRepo({
      'a.rs': [
        'pub fn param() {}',
        'pub fn a() {}',
        'pub fn z() {}',
        'pub fn width() {}',
        'pub struct Point { pub width: i32 }',
        'pub fn caller(xs: Vec<i32>, p: Point) {',
        '    for item in xs {',
        '        fn inner(param: i32) { param(); }',
        '    }',
        '    let f = |a: i32| a();',
        '    let g = move |z| z();',
        '    let Point { width } = p;',
        '    width();',
        '}',
      ].join('\n'),
    });

    const caller = repo.symbolId('a.rs', 'caller');
    const rows = repo.db
      .prepare(
        `SELECT target_symbol_id AS target, confidence FROM symbol_refs
          WHERE name IN ('param', 'a', 'z', 'width') AND kind = 'call'`
      )
      .all() as Array<{ target: number | null; confidence: string }>;
    expect(rows).toHaveLength(4);
    for (const row of rows) {
      expect(row).toMatchObject({ target: null, confidence: 'unresolved' });
    }
    expect(repo.callEdges(caller).filter((edge) => edge.kind === 'calls')).toHaveLength(0);
  });

  it('leaves calls shadowed by Scala val/var inside for bodies unresolved', async () => {
    const repo = await makeRepo({
      'a.scala': [
        'object A {',
        '  def helper(): Int = 1',
        '  def caller(xs: List[Int]) = {',
        '    for (i <- xs) {',
        '      val helper = 2',
        '      helper()',
        '    }',
        '  }',
        '}',
      ].join('\n'),
    });

    const rows = repo.db
      .prepare(
        `SELECT target_symbol_id AS target, confidence FROM symbol_refs
          WHERE name = 'helper' AND kind = 'call'`
      )
      .all() as Array<{ target: number | null; confidence: string }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ target: null, confidence: 'unresolved' });
  });

  it('leaves calls shadowed by C/C++ locals unresolved', async () => {
    const repo = await makeRepo({
      'a.c': [
        'int helper(void) { return 1; }',
        'int caller(void) { int helper = 2; return helper(); }',
        'int caller2(void) { int a, helper; a = 0; return helper(); }',
      ].join('\n'),
      'b.cpp': [
        'int helper() { return 1; }',
        'int caller() { auto helper = 2; return helper(); }',
      ].join('\n'),
    });

    const rows = repo.db
      .prepare(
        `SELECT f.path AS path, r.target_symbol_id AS target, r.confidence
           FROM symbol_refs r JOIN files f ON f.id = r.file_id
          WHERE r.name = 'helper' AND r.kind = 'call'`
      )
      .all() as Array<{ path: string; target: number | null; confidence: string }>;
    expect(rows).toHaveLength(3);
    for (const row of rows) {
      expect(row).toMatchObject({ target: null, confidence: 'unresolved' });
    }
  });

  it('does not let a value binding shadow a type reference', async () => {
    const repo = await makeRepo({
      'a.ts': [
        'export class Widget {}',
        'export function caller(Widget) { const w: Widget = new Widget(); return w; }',
      ].join('\n'),
    });

    const widget = repo.symbolId('a.ts', 'Widget');
    const rows = repo.db
      .prepare(
        `SELECT kind, target_symbol_id AS target, confidence
           FROM symbol_refs WHERE name = 'Widget' ORDER BY id`
      )
      .all() as Array<{ kind: string; target: number | null; confidence: string }>;

    expect(rows.find((row) => row.kind === 'type')).toMatchObject({
      target: widget,
      confidence: 'exact',
    });
    // The value-space construction is the parameter, so it must not bind the class.
    expect(rows.find((row) => row.kind === 'new')).toMatchObject({
      target: null,
      confidence: 'unresolved',
    });
  });

  it('removes stale local bindings when a re-parse drops the binding', async () => {
    const repo = await makeRepo({
      'a.ts': [
        'export function helper() { return 1; }',
        'export function caller(shadow) { return helper(); }',
      ].join('\n'),
    });
    const bindingsForCaller = (): Array<{ name: string }> =>
      repo.db
        .prepare(
          `SELECT lb.name FROM local_bindings lb
             JOIN symbols s ON s.id = lb.symbol_id
            WHERE s.file_id = ? AND s.name = 'caller'`
        )
        .all(repo.fileId('a.ts')) as Array<{ name: string }>;

    expect(bindingsForCaller()).toContainEqual({ name: 'shadow' });

    repo.write(
      'a.ts',
      ['export function helper() { return 1; }', 'export function caller() { return helper(); }'].join(
        '\n'
      )
    );
    await buildGraph(repo.db, repo.dir);

    expect(bindingsForCaller()).toEqual([]);
    expect(repo.ref('a.ts', 'helper')).toMatchObject({ confidence: 'exact' });
  });
});

describe('named-import proofs (v12)', () => {
  it('never claims exact for a name the named import did not introduce (C1)', async () => {
    const repo = await makeRepo({
      'lib.ts': [
        'export function helper() { return 1; }',
        'export function other() { return 2; }',
      ].join('\n'),
      'use.ts':
        "import { other } from './lib.js';\n" +
        'export function f() { return helper(); }\n',
    });

    const helper = repo.symbolId('lib.ts', 'helper');
    const ref = repo.ref('use.ts', 'helper');
    expect(ref.confidence).not.toBe('exact');
    // The global-unique fallback may still find the only exported `helper`, heuristically.
    expect(ref.target).toBe(helper);
    expect(ref.confidence).toBe('heuristic');
  });

  it('claims exact for an aliased named import', async () => {
    const repo = await makeRepo({
      'lib.ts': 'export function helper() { return 1; }\n',
      'use.ts':
        "import { helper as h } from './lib.js';\n" +
        'export function f() { return h(); }\n',
    });
    const helper = repo.symbolId('lib.ts', 'helper');
    expect(repo.ref('use.ts', 'h')).toMatchObject({ target: helper, confidence: 'exact' });
  });

  it('leaves a bare default-import call unresolved', async () => {
    const repo = await makeRepo({
      'lib.ts': 'export default function make() { return 1; }\n',
      'use.ts':
        "import make from './lib.js';\n" + 'export function f() { return make(); }\n',
    });
    expect(repo.ref('use.ts', 'make')).toMatchObject({
      target: null,
      confidence: 'unresolved',
    });
    // The import itself resolved, and the proof row is the default marker that makes the
    // resolver refuse a bare-name claim.
    const importRow = repo.db
      .prepare('SELECT resolved, resolved_file_id FROM imports WHERE file_id = ?')
      .get(repo.fileId('use.ts')) as { resolved: number; resolved_file_id: number | null };
    expect(importRow.resolved).toBe(1);
    expect(importRow.resolved_file_id).not.toBeNull();
    const proof = repo.db
      .prepare(
        `SELECT local_name, imported_name FROM import_bindings WHERE file_id = ?`
      )
      .get(repo.fileId('use.ts')) as { local_name: string; imported_name: string | null };
    expect(proof).toEqual({ local_name: 'make', imported_name: 'default' });
  });

  it('claims exact for a Python from-import name', async () => {
    const repo = await makeRepo({
      'lib.py': 'def helper():\n    return 1\n',
      'use.py': 'from lib import helper\n\n\ndef caller():\n    return helper()\n',
    });
    const helper = repo.symbolId('lib.py', 'helper');
    expect(repo.ref('use.py', 'helper')).toMatchObject({ target: helper, confidence: 'exact' });
  });

  it('claims exact for a Java static import member', async () => {
    const repo = await makeRepo({
      'pkg/C.java': [
        'package pkg;',
        'public class C {',
        '  public static int member() { return 1; }',
        '}',
      ].join('\n'),
      'App.java': [
        'import static pkg.C.member;',
        'public class App {',
        '  public int f() { return member(); }',
        '}',
      ].join('\n'),
    });
    const member = repo.symbolId('pkg/C.java', 'member');
    expect(repo.ref('App.java', 'member')).toMatchObject({
      target: member,
      confidence: 'exact',
    });
  });

  it('claims exact for a Java class import used as a type', async () => {
    const repo = await makeRepo({
      'pkg/C.java': 'package pkg;\npublic class C {}\n',
      'App.java': 'import pkg.C;\npublic class App { C field; }\n',
    });
    const type = repo.symbolId('pkg/C.java', 'C');
    expect(repo.ref('App.java', 'C')).toMatchObject({ target: type, confidence: 'exact' });
  });

  it('claims exact for a Rust use-list item and its alias', async () => {
    const repo = await makeRepo({
      'src/lib.rs': [
        'pub fn helper() -> i32 { 1 }',
        'pub fn other() -> i32 { 2 }',
      ].join('\n'),
      'src/use.rs': [
        'use crate::lib::{helper, other as o};',
        'fn caller() -> i32 { helper() + o() }',
      ].join('\n'),
    });
    const helper = repo.symbolId('src/lib.rs', 'helper');
    const other = repo.symbolId('src/lib.rs', 'other');
    expect(repo.ref('src/use.rs', 'helper')).toMatchObject({
      target: helper,
      confidence: 'exact',
    });
    expect(repo.ref('src/use.rs', 'o')).toMatchObject({ target: other, confidence: 'exact' });
  });

  it('claims exact for a private Rust item imported by name', async () => {
    const repo = await makeRepo({
      'src/lib.rs': 'fn hidden() -> i32 { 1 }\n',
      'src/use.rs': 'use crate::lib::hidden;\nfn caller() -> i32 { hidden() }\n',
    });
    const hidden = repo.symbolId('src/lib.rs', 'hidden');
    expect(repo.ref('src/use.rs', 'hidden')).toMatchObject({
      target: hidden,
      confidence: 'exact',
    });
  });

  it('keeps a Rust module use a namespace alias, not a named proof', async () => {
    const repo = await makeRepo({
      'src/use/lib.rs': 'pub fn helper() -> i32 { 1 }\n',
      'src/use.rs': 'use self::lib;\nfn caller() -> i32 { lib::helper() }\n',
    });
    const helper = repo.symbolId('src/use/lib.rs', 'helper');
    expect(repo.ref('src/use.rs', 'helper')).toMatchObject({
      target: helper,
      confidence: 'exact',
    });
    const binding = repo.db
      .prepare(
        `SELECT imported_name FROM import_bindings
          WHERE file_id = ? AND local_name = 'lib'`
      )
      .get(repo.fileId('src/use.rs')) as { imported_name: string | null } | undefined;
    expect(binding).toEqual({ imported_name: null });
  });

  it('ignores a method of a function-local class (proof candidates)', async () => {
    const repo = await makeRepo({
      'lib.ts': [
        'export function parse() { return 1; }',
        'function wrapper() { class Local { parse() { return 2; } } return new Local(); }',
      ].join('\n'),
      'use.ts':
        "import { parse } from './lib.js';\n" +
        'export function f() { return parse(); }\n',
    });
    const parse = repo.symbolId('lib.ts', 'parse');
    expect(repo.ref('use.ts', 'parse')).toMatchObject({ target: parse, confidence: 'exact' });
  });

  it('does not bind a broken import to a method of a function-local class', async () => {
    const repo = await makeRepo({
      'lib.ts':
        'function wrapper() { class Local { parse() { return 2; } } return new Local(); }\n',
      'use.ts':
        "import { parse } from './lib.js';\n" +
        'export function f() { return parse(); }\n',
    });
    expect(repo.ref('use.ts', 'parse')).toMatchObject({
      target: null,
      confidence: 'unresolved',
    });
  });

  it('ignores a same-named local inside a non-exported function (proof candidates)', async () => {
    const repo = await makeRepo({
      'lib.ts': [
        'export function parse() { return 1; }',
        'function wrapper() { const parse = 2; return parse; }',
      ].join('\n'),
      'use.ts':
        "import { parse } from './lib.js';\n" +
        'export function f() { return parse(); }\n',
    });
    const parse = repo.symbolId('lib.ts', 'parse');
    expect(repo.ref('use.ts', 'parse')).toMatchObject({ target: parse, confidence: 'exact' });
  });

  it('ignores a same-named local inside an exported arrow (proof candidates)', async () => {
    const repo = await makeRepo({
      'lib.ts': [
        'export function parse() { return 1; }',
        'export const parseAll = () => { const parse = 2; return parse; };',
      ].join('\n'),
      'use.ts':
        "import { parse } from './lib.js';\n" +
        'export function f() { return parse(); }\n',
    });
    const parse = repo.symbolId('lib.ts', 'parse');
    expect(repo.ref('use.ts', 'parse')).toMatchObject({ target: parse, confidence: 'exact' });
  });

  it('ignores a Rust fn declared inside another fn (proof candidates)', async () => {
    const repo = await makeRepo({
      'src/lib.rs': [
        'pub fn helper() -> i32 { 1 }',
        'fn outer() -> i32 { fn helper() -> i32 { 2 } helper() }',
      ].join('\n'),
      'src/use.rs': 'use crate::lib::helper;\nfn caller() -> i32 { helper() }\n',
    });
    const helper = repo.symbolId('src/lib.rs', 'helper');
    expect(repo.ref('src/use.rs', 'helper')).toMatchObject({
      target: helper,
      confidence: 'exact',
    });
  });

  it('dedupes identical proof pairs from repeated identical imports', async () => {
    const repo = await makeRepo({
      'lib.ts': 'export function helper() { return 1; }\n',
      'use.ts': [
        "import { helper } from './lib.js';",
        "import { helper } from './lib.js';",
        'export function f() { return helper(); }',
      ].join('\n'),
    });
    const helper = repo.symbolId('lib.ts', 'helper');
    expect(repo.ref('use.ts', 'helper')).toMatchObject({ target: helper, confidence: 'exact' });
  });

  it('does not create a bare-name Go proof from a package import', async () => {
    const repo = await makeRepo({
      'go.mod': 'module example.com/mod\n\ngo 1.22\n',
      'lib/lib.go': 'package lib\n\nfunc Helper() int { return 1 }\n',
      'use/use.go': [
        'package use',
        '',
        'import "example.com/mod/lib"',
        '',
        'func Caller() int { return Helper() }',
        '',
      ].join('\n'),
    });
    // Go imports bind a package qualifier, never a bare name: the reference may fall back to
    // the global-unique heuristic but must never be claimed exact.
    const ref = repo.ref('use/use.go', 'Helper');
    expect(ref.confidence).not.toBe('exact');
    const binding = repo.db
      .prepare(
        `SELECT imported_name FROM import_bindings
          WHERE file_id = ? AND local_name = 'lib'`
      )
      .get(repo.fileId('use/use.go')) as { imported_name: string | null } | undefined;
    expect(binding).toEqual({ imported_name: null });
  });
});

describe('Go, Elixir, and Rust declaration symbols', () => {
  it('indexes a Go type and resolves a receiver call through it', async () => {
    const repo = await makeRepo({
      'main.go': [
        'package main',
        '',
        'type Service struct{}',
        '',
        'func (s *Service) Run() {}',
        '',
        'func caller(s Service) { s.Run() }',
        '',
      ].join('\n'),
    });

    const run = repo.symbolId('main.go', 'Run');
    const found = findSymbols(repo.db, 'Service');
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ kind: 'type' });
    expect(resolveSymbolTarget(repo.db, 'Service')).toMatchObject({ kind: 'symbol' });
    expect(repo.ref('main.go', 'Run')).toMatchObject({ target: run, confidence: 'heuristic' });
  });

  it('does not bind a Go struct receiver call to a same-named package function', async () => {
    const repo = await makeRepo({
      'main.go': [
        'package main',
        '',
        'type Service struct{}',
        '',
        'func Run() {}',
        '',
        'func caller(s Service) { s.Run() }',
        '',
      ].join('\n'),
    });

    // A free function is not a method of `Service`; the receiver rule has no genuine
    // member, so the call stays unresolved rather than binding the package function.
    expect(repo.ref('main.go', 'Run')).toMatchObject({ target: null, confidence: 'unresolved' });
    const caller = repo.symbolId('main.go', 'caller');
    expect(repo.callEdges(caller).filter((edge) => edge.kind === 'calls')).toHaveLength(0);
  });

  it('does not bind a Go interface receiver call to a same-named package function', async () => {
    const repo = await makeRepo({
      'main.go': [
        'package main',
        '',
        'type Runner interface { Run() }',
        '',
        'func Run() {}',
        '',
        'func caller(r Runner) { r.Run() }',
        '',
      ].join('\n'),
    });

    expect(repo.ref('main.go', 'Run')).toMatchObject({ target: null, confidence: 'unresolved' });
    const caller = repo.symbolId('main.go', 'caller');
    expect(repo.callEdges(caller).filter((edge) => edge.kind === 'calls')).toHaveLength(0);
  });

  it('indexes Elixir modules and functions without def-keyword references', async () => {
    const repo = await makeRepo({
      'lib/demo.ex': 'defmodule Demo do\n  def run do\n    1\n  end\nend\n',
    });

    const demo = repo.symbolId('lib/demo.ex', 'Demo');
    const run = repo.symbolId('lib/demo.ex', 'run');
    expect(findSymbols(repo.db, 'Demo')).toEqual([
      expect.objectContaining({ id: demo, kind: 'class' }),
    ]);
    expect(findSymbols(repo.db, 'run')).toEqual([
      expect.objectContaining({ id: run, kind: 'method' }),
    ]);
    expect(resolveSymbolTarget(repo.db, 'Demo')).toMatchObject({ kind: 'symbol' });

    const defRefs = repo.db
      .prepare(
        "SELECT COUNT(*) AS c FROM symbol_refs WHERE name IN ('defmodule','def','defp','defmacro')"
      )
      .get() as { c: number };
    expect(defRefs.c).toBe(0);
  });

  it('hides the internal Rust impl container from user-facing queries', async () => {
    const repo = await makeRepo({
      'src/lib.rs': 'pub struct Service;\nimpl Service {\n  fn run(&self) {}\n}\n',
    });

    // The internal container is kept for member lookup (Task 6); it must not read as
    // a second user-facing `Service` definition.
    const implCount = (
      repo.db.prepare("SELECT COUNT(*) AS c FROM symbols WHERE kind = 'impl'").get() as { c: number }
    ).c;
    expect(implCount).toBe(1);

    const found = findSymbols(repo.db, 'Service');
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ kind: 'class' });
    expect(resolveSymbolTarget(repo.db, 'Service')).toMatchObject({
      kind: 'symbol',
      symbol: { kind: 'class' },
    });

    const context = symbolContext(repo.db, 'Service');
    expect(context && 'definitions' in context ? context.definitions : []).toHaveLength(1);

    // The impl container still backs `Class.method` lookup for its members.
    const run = repo.symbolId('src/lib.rs', 'run');
    expect(resolveSymbolTarget(repo.db, 'Service.run')).toMatchObject({
      kind: 'symbol',
      symbol: { id: run },
    });
  });

  it('resolves an impl-header implemented type to the struct, not the hidden container', async () => {
    const repo = await makeRepo({
      'src/lib.rs': 'pub struct Service;\nimpl Service {\n  fn run(&self) {}\n}\n',
    });

    const service = findSymbols(repo.db, 'Service')[0]!.id;
    expect(repo.ref('src/lib.rs', 'Service')).toMatchObject({
      target: service,
      confidence: 'exact',
    });
  });

  it('never binds an impl-header reference to the hidden container', async () => {
    const repo = await makeRepo({
      'a.rs': 'impl External for Service { fn run(&self) {} }\n',
    });

    // Neither side has a user-facing definition, so the reference stays unresolved
    // instead of being absorbed by the internal `impl` row named after the type.
    expect(repo.ref('a.rs', 'Service')).toMatchObject({ target: null, confidence: 'unresolved' });
  });

  it('resolves a self call through a path-qualified impl path', async () => {
    const repo = await makeRepo({
      'src/service.rs': [
        'pub struct Service;',
        'impl crate::service::Service {',
        '  fn render(&self) {}',
        '  fn caller(&self) { self.render(); }',
        '}',
      ].join('\n'),
    });

    const render = repo.symbolId('src/service.rs', 'render');
    expect(repo.ref('src/service.rs', 'render')).toMatchObject({
      target: render,
      confidence: 'heuristic',
    });
    // The container is named after the implemented type, so member lookup still works.
    expect(resolveSymbolTarget(repo.db, 'Service.render')).toMatchObject({
      kind: 'symbol',
      symbol: { id: render },
    });
  });

  it('leaves a self call unresolved when duplicate impl blocks declare the method', async () => {
    const repo = await makeRepo({
      'a.rs': [
        'struct Service;',
        'impl Service { fn run(&self) {} }',
        'impl Service { fn run(&self) {} fn caller(&self) { self.run(); } }',
      ].join('\n'),
    });

    expect(repo.ref('a.rs', 'run')).toMatchObject({ target: null, confidence: 'unresolved' });
  });

  it('does not bind a self call across impl blocks of different types', async () => {
    const repo = await makeRepo({
      'a.rs': [
        'struct Renderer;',
        'struct Service;',
        'impl Renderer { fn render(&self) {} }',
        'impl Service { fn caller(&self) { self.render(); } }',
      ].join('\n'),
    });

    expect(repo.ref('a.rs', 'render')).toMatchObject({ target: null, confidence: 'unresolved' });
  });
});

describe('destructuring defaults and binding positions', () => {
  it('resolves a call in a destructuring default and emits the call edge', async () => {
    const repo = await makeRepo({
      'a.ts': [
        'export function helper() { return 1; }',
        'export function caller(obj) {',
        '  const { x = helper() } = obj;',
        '  return x;',
        '}',
      ].join('\n'),
    });

    const helper = repo.symbolId('a.ts', 'helper');
    const caller = repo.symbolId('a.ts', 'caller');

    expect(repo.ref('a.ts', 'helper')).toMatchObject({ target: helper, confidence: 'exact' });
    expect(repo.callEdges(caller)).toContainEqual({ to: helper, kind: 'calls' });
  });

  it('resolves a computed destructuring key as a reference', async () => {
    const repo = await makeRepo({
      'a.ts': [
        "export const KEY = 'x';",
        'export function caller(obj) {',
        '  const { [KEY]: value } = obj;',
        '  return value;',
        '}',
      ].join('\n'),
    });

    const key = repo.symbolId('a.ts', 'KEY');
    expect(repo.ref('a.ts', 'KEY')).toMatchObject({ target: key, confidence: 'exact' });
  });

  it('does not emit a ref for a Go struct field that shares a function name', async () => {
    const repo = await makeRepo({
      'main.go': [
        'package main',
        '',
        'func Name() {}',
        '',
        'type S struct {',
        '  Name string',
        '}',
        '',
      ].join('\n'),
    });

    const refs = repo.db
      .prepare("SELECT COUNT(*) AS c FROM symbol_refs WHERE name = 'Name'")
      .get() as { c: number };
    expect(refs.c).toBe(0);
  });

  it('does not emit refs for grouped Go field names', async () => {
    const repo = await makeRepo({
      'main.go': [
        'package main',
        '',
        'func B() {}',
        '',
        'type S struct {',
        '  A, B string',
        '}',
        '',
      ].join('\n'),
    });

    const refs = repo.db
      .prepare("SELECT COUNT(*) AS c FROM symbol_refs WHERE name IN ('A', 'B')")
      .get() as { c: number };
    expect(refs.c).toBe(0);
  });
});

// Review fixes for #26: each case was measured against the pre-fix tree and was wrong there.
describe('review regressions', () => {
  it('indexes declarations nested in an exported function body', async () => {
    // The export branch returned before descending, so this file indexed no `inner`
    // while the same code without `export` did.
    const repo = await makeRepo({
      'a.ts': [
        'export function outer() {',
        '  function inner() { return 1; }',
        '  return inner();',
        '}',
        'export default function top() {',
        '  function nested() { return 2; }',
        '  return nested();',
        '}',
      ].join('\n'),
    });
    for (const name of ['inner', 'nested']) {
      const row = repo.db
        .prepare('SELECT id FROM symbols WHERE name = ?')
        .get(name) as { id: number } | undefined;
      expect(row, name).toBeDefined();
    }
    expect(repo.ref('a.ts', 'inner')).toMatchObject({ target: repo.symbolId('a.ts', 'inner'), confidence: 'exact' });
  });

  it('stores a non-zero complexity for a const-declared function', async () => {
    // Hotspot score is fanIn * complexity * (1 + churn), so complexity 0 made every
    // `const fn = () => ...` ineligible for ever being a hotspot.
    const repo = await makeRepo({
      'a.ts': 'export const decide = (a: number, b: number) => { if (a) return 1; if (b) return 2; return 0; };\n',
    });
    const row = repo.db
      .prepare("SELECT complexity FROM symbols WHERE name = 'decide'")
      .get() as { complexity: number };
    expect(row.complexity).toBeGreaterThan(1);
  });

  it('treats Python unpacking and walrus targets as bindings, not exact refs', async () => {
    // `helper, other = obj` used to emit an `exact` reference to the module function
    // and the next call resolved `exact` to it.
    const repo = await makeRepo({
      'lib.py': 'def helper():\n    return 1\n',
      'use.py': [
        'from lib import helper',
        '',
        'def a(obj):',
        '    helper, other = obj',
        '    return helper()',
        '',
        'def b(obj):',
        '    (helper := obj)',
        '    return helper()',
        '',
      ].join('\n'),
    });
    const rows = repo.db
      .prepare(
        `SELECT target_symbol_id AS target, confidence FROM symbol_refs
          WHERE file_id = ? AND name = 'helper' ORDER BY id`
      )
      .all(repo.fileId('use.py')) as Array<{ target: number | null; confidence: string }>;
    // The bindings must not be reported as references to the imported function at all.
    for (const row of rows) {
      expect(row.confidence).not.toBe('exact');
    }
  });

  it('re-resolves an import whose missing target appears later', async () => {
    // Only the parse writes imports, and the hash cache skips the unchanged importer,
    // so the import stayed `resolved = 0` (a false broken import) until --rebuild.
    const repo = await makeRepo({
      'b.ts': "import { later } from './later';\nexport function b() { return later(); }\n",
    });
    const before = repo.db
      .prepare('SELECT resolved FROM imports WHERE file_id = ?')
      .get(repo.fileId('b.ts')) as { resolved: number };
    expect(before.resolved).toBe(0);

    repo.write('later.ts', 'export function later() { return 1; }\n');
    await buildGraph(repo.db, repo.dir);
    const after = repo.db
      .prepare('SELECT resolved FROM imports WHERE file_id = ?')
      .get(repo.fileId('b.ts')) as { resolved: number };
    expect(after.resolved).toBe(1);
  });

  it('does not claim a named import exact to a non-exported class member', async () => {
    // `import { run } from './a'` proves `run` is a name `a.ts` exports. A method of a
    // class in that file is not that name; the same rule exists for Java static imports.
    const repo = await makeRepo({
      'a.ts': 'export class Service { run() { return 1; } }\n',
      'b.ts': "import { run } from './a';\nexport function caller() { return run(); }\n",
    });
    expect(repo.ref('b.ts', 'run').confidence).not.toBe('exact');
  });

  it('binds a Java lambda parameter instead of a same-named static method', async () => {
    const repo = await makeRepo({
      'C.java': [
        'public class C {',
        '  static int helper() { return 1; }',
        '  int run(java.util.List<Integer> xs) {',
        '    int total = 0;',
        '    xs.forEach((helper) -> System.out.print(helper));',
        '    return total;',
        '  }',
        '}',
      ].join('\n'),
    });
    const rows = repo.db
      .prepare(
        `SELECT target_symbol_id AS target, confidence FROM symbol_refs
          WHERE file_id = ? AND name = 'helper' ORDER BY id`
      )
      .all(repo.fileId('C.java')) as Array<{ target: number | null; confidence: string }>;
    for (const row of rows) {
      expect(row.confidence).not.toBe('exact');
    }
    const bindings = repo.db
      .prepare("SELECT COUNT(*) AS c FROM local_bindings WHERE file_id = ? AND name = 'helper'")
      .get(repo.fileId('C.java')) as { c: number };
    expect(bindings.c).toBeGreaterThan(0);
  });
});
