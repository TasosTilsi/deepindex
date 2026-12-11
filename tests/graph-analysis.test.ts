import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import {
  makeRefDb,
  addFile,
  addSymbol,
  addImport,
  addRef,
  addEdge,
  addCommitFile,
} from './helpers/ref-db.js';
import { impact, testsFor, deadCode, findCycles } from '../src/graph/analysis.js';

describe('impact (task 3.1)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeRefDb();
  });

  afterEach(() => {
    db.close();
  });

  it('classifies an exported helper called from another module as a likely breaking change', () => {
    const helperFile = addFile(db, 'src/lib/helper.ts');
    const helperId = addSymbol(db, helperFile, 'helper');
    const useFile = addFile(db, 'src/app/use.ts');
    const useId = addSymbol(db, useFile, 'use');
    const otherFile = addFile(db, 'src/app/other.ts');
    addRef(db, useFile, helperId, { name: 'helper', kind: 'call', fromSymbolId: useId });
    addImport(db, otherFile, helperFile);
    addEdge(db, useId, helperId, 'calls');

    const report = impact(db, 'helper', { includeTests: false });

    expect(report).not.toBeNull();
    expect(report!.exportedSurface).toBe(true);
    expect(report!.crossModule).toBe(true);
    expect(report!.breakingChange).toBe('likely');
    expect(report!.confidence).toBe('exact');
    expect(report!.directCallers.map((c) => c.symbol.path)).toEqual(['src/app/use.ts']);
    expect(report!.affectedFiles).toEqual([
      { path: 'src/app/other.ts', reason: 'importer' },
      { path: 'src/app/use.ts', reason: 'caller' },
    ]);
  });

  it('classifies an unexported symbol called from its own file as unlikely', () => {
    const file = addFile(db, 'src/lib/local.ts');
    const hidden = addSymbol(db, file, 'hidden', { exported: false });
    const caller = addSymbol(db, file, 'caller');
    addRef(db, file, hidden, { name: 'hidden', fromSymbolId: caller });

    const report = impact(db, hidden, { includeTests: false });

    expect(report!.exportedSurface).toBe(false);
    expect(report!.crossModule).toBe(false);
    expect(report!.breakingChange).toBe('unlikely');
  });

  it('classifies an exported symbol called from the same module as possible', () => {
    const libFile = addFile(db, 'src/lib/shared.ts');
    const shared = addSymbol(db, libFile, 'shared');
    const callerFile = addFile(db, 'src/lib/caller.ts');
    const caller = addSymbol(db, callerFile, 'caller');
    addRef(db, callerFile, shared, { name: 'shared', fromSymbolId: caller });

    const report = impact(db, 'shared', { includeTests: false });

    expect(report!.crossModule).toBe(false);
    expect(report!.breakingChange).toBe('possible');
  });

  it('reports the weakest caller confidence', () => {
    const file = addFile(db, 'src/lib/a.ts');
    const target = addSymbol(db, file, 'target');
    const callerFile = addFile(db, 'src/app/caller.ts');
    const caller = addSymbol(db, callerFile, 'caller');
    addRef(db, callerFile, target, {
      name: 'target',
      fromSymbolId: caller,
      confidence: 'heuristic',
    });

    const report = impact(db, 'target', { includeTests: false });

    expect(report!.confidence).toBe('heuristic');
  });

  it('walks transitive callers by depth and respects the depth cap', () => {
    const targetFile = addFile(db, 'src/core/zero.ts');
    const target = addSymbol(db, targetFile, 'zero');
    const ids: number[] = [];
    for (let i = 1; i <= 12; i++) {
      const file = addFile(db, `src/chain/level${String(i).padStart(2, '0')}.ts`);
      ids.push(addSymbol(db, file, `level${i}`));
    }
    for (let i = 0; i < ids.length; i++) {
      addEdge(db, ids[i]!, i === 0 ? target : ids[i - 1]!, 'calls');
    }

    const capped = impact(db, 'zero', { depth: 100, includeTests: false });
    expect(capped!.transitiveCallers.byDepth.map((g) => g.depth)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10,
    ]);
    expect(capped!.transitiveCallers.total).toBe(10);

    const shallow = impact(db, 'zero', { depth: 2, includeTests: false });
    expect(shallow!.transitiveCallers.byDepth.map((g) => g.depth)).toEqual([1, 2]);
    expect(shallow!.transitiveCallers.total).toBe(2);
    expect(shallow!.transitiveCallers.byDepth[0]!.symbols.map((s) => s.name)).toEqual([
      'level1',
    ]);

    const none = impact(db, 'zero', { depth: 0, includeTests: false });
    expect(none!.transitiveCallers.total).toBe(0);
    expect(none!.transitiveCallers.byDepth).toEqual([]);
  });

  it('returns null for ambiguous targets', () => {
    const a = addFile(db, 'src/a.ts');
    const b = addFile(db, 'src/b.ts');
    addSymbol(db, a, 'dup');
    addSymbol(db, b, 'dup');

    expect(impact(db, 'dup')).toBeNull();
  });
});

describe('testsFor (task 3.1)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeRefDb();
  });

  afterEach(() => {
    db.close();
  });

  function fixture(): { helperFile: number; helperId: number } {
    const helperFile = addFile(db, 'src/lib/helper.ts');
    const helperId = addSymbol(db, helperFile, 'helper');
    return { helperFile, helperId };
  }

  it('lists a calling test file as reachable', () => {
    const { helperId } = fixture();
    const testFile = addFile(db, 'tests/app.test.ts');
    const testSymbol = addSymbol(db, testFile, 'appTest');
    addRef(db, testFile, helperId, { name: 'helper', fromSymbolId: testSymbol });

    const page = testsFor(db, 'helper');

    expect(page.items).toEqual([{ path: 'tests/app.test.ts', reason: 'reachable' }]);
    expect(page.total).toBe(1);
    expect(page.omitted).toBe(0);
  });

  it('lists a test file that imports the symbol file as reachable', () => {
    const { helperFile } = fixture();
    addFile(db, 'tests/import-only.test.ts');
    const testFile = addFile(db, 'tests/import-only.spec.ts');
    addImport(db, testFile, helperFile);

    // The .test.ts file has no relation and is not listed; the .spec.ts importer is.
    const page = testsFor(db, 'helper');

    expect(page.items).toEqual([
      { path: 'tests/import-only.spec.ts', reason: 'reachable' },
    ]);
  });

  it('follows imports transitively up to three hops', () => {
    const { helperFile } = fixture();
    const mid = addFile(db, 'src/app/mid.ts');
    addImport(db, mid, helperFile);
    const deepTest = addFile(db, 'tests/deep.test.ts');
    addImport(db, deepTest, mid);

    // Four import hops: the test reaches this file only at depth 4 and its stem
    // does not match, so it must not be listed.
    const farTest = addFile(db, 'tests/far.test.ts');
    const n1 = addFile(db, 'src/n1.ts');
    const n2 = addFile(db, 'src/n2.ts');
    const n3 = addFile(db, 'src/n3.ts');
    addImport(db, farTest, n1);
    addImport(db, n1, n2);
    addImport(db, n2, n3);
    addImport(db, n3, helperFile);

    const page = testsFor(db, 'helper');

    expect(page.items.map((t) => t.path)).toEqual(['tests/deep.test.ts']);
  });

  it('lists a matching-basename unrelated test as convention and skips unrelated tests', () => {
    const { helperFile } = fixture();
    addImport(db, addFile(db, 'src/app/consumer.ts'), helperFile);
    addFile(db, 'tests/helper.test.ts');
    addFile(db, 'tests/whatever.test.ts');

    const page = testsFor(db, 'helper');

    expect(page.items).toEqual([{ path: 'tests/helper.test.ts', reason: 'convention' }]);
    expect(page.total).toBe(1);
  });

  it('recognises common test naming conventions', () => {
    const { helperFile } = fixture();
    addImport(db, addFile(db, 'src/app/consumer.ts'), helperFile);
    const names = [
      '__tests__/helper.ts',
      'tests/helper.spec.ts',
      'tests/helper_test.go',
      'tests/test_helper.py',
    ];
    for (const name of names) addFile(db, name);

    const page = testsFor(db, 'helper');

    expect(page.items.map((t) => t.path)).toEqual(names);
    expect(page.items.every((t) => t.reason === 'convention')).toBe(true);
  });

  it('shares impact affectedTests when includeTests is not disabled', () => {
    const { helperFile, helperId } = fixture();
    addImport(db, addFile(db, 'src/app/consumer.ts'), helperFile);
    const testFile = addFile(db, 'tests/helper.test.ts');
    const testSymbol = addSymbol(db, testFile, 'helperTest');
    addRef(db, testFile, helperId, { name: 'helper', fromSymbolId: testSymbol });

    const report = impact(db, 'helper');

    expect(report!.affectedTests).toEqual([
      { path: 'tests/helper.test.ts', reason: 'reachable' },
    ]);
  });

  it('pages truthfully', () => {
    const { helperFile } = fixture();
    addImport(db, addFile(db, 'src/app/consumer.ts'), helperFile);
    for (const name of [
      'tests/a/helper.test.ts',
      'tests/b/helper.test.ts',
      'tests/c/helper.test.ts',
    ]) {
      addFile(db, name);
    }

    const first = testsFor(db, 'helper', { limit: 2 });
    expect(first.total).toBe(3);
    expect(first.items).toHaveLength(2);
    expect(first.omitted).toBe(1);

    const last = testsFor(db, 'helper', { limit: 2, offset: 2 });
    expect(last.total).toBe(3);
    expect(last.items).toHaveLength(1);
    expect(last.omitted).toBe(2);
  });

  it('returns an empty page for ambiguous or unknown targets', () => {
    const a = addFile(db, 'src/a.ts');
    const b = addFile(db, 'src/b.ts');
    addSymbol(db, a, 'dup');
    addSymbol(db, b, 'dup');

    expect(testsFor(db, 'dup')).toEqual({ total: 0, items: [], omitted: 0 });
    expect(testsFor(db, 'missing')).toEqual({ total: 0, items: [], omitted: 0 });
  });
});

describe('deadCode (task 3.2)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeRefDb();
  });

  afterEach(() => {
    db.close();
  });

  it('reports only unreferenced exported symbols in files that have importers', () => {
    const liveFile = addFile(db, 'src/lib/live.ts');
    const used = addSymbol(db, liveFile, 'used');
    addSymbol(db, liveFile, 'orphan');
    addSymbol(db, liveFile, 'hidden', { exported: false });

    const zzFile = addFile(db, 'src/lib/zz.ts');
    addSymbol(db, zzFile, 'zzOrphan');

    const consumerFile = addFile(db, 'src/app/consumer.ts');
    const consumer = addSymbol(db, consumerFile, 'consumer');
    addImport(db, consumerFile, liveFile);
    addImport(db, consumerFile, zzFile);
    addRef(db, consumerFile, used, { name: 'used', fromSymbolId: consumer });

    const page = deadCode(db);

    expect(page.total).toBe(1);
    expect(page.omitted).toBe(0);
    expect(page.items[0]!.symbols.map((s) => s.name)).toEqual(['orphan', 'zzOrphan']);
    expect(page.items[0]!.symbols.map((s) => s.path)).toEqual([
      'src/lib/live.ts',
      'src/lib/zz.ts',
    ]);
    expect(page.items[0]!.reason).toContain('exported');
  });

  it('excludes conventional entry files, route/handler names and files with no importers', () => {
    const consumerFile = addFile(db, 'src/app/consumer.ts');
    addSymbol(db, consumerFile, 'consumer');

    const mainFile = addFile(db, 'src/main.ts');
    addSymbol(db, mainFile, 'boot');
    addImport(db, consumerFile, mainFile);

    const indexFile = addFile(db, 'src/nested/index.ts');
    addSymbol(db, indexFile, 'entry');
    addImport(db, consumerFile, indexFile);

    const apiFile = addFile(db, 'src/lib/api.ts');
    addSymbol(db, apiFile, 'getRouteHandler');
    addImport(db, consumerFile, apiFile);

    // Never imported: an entry surface, not a dead-code finding.
    const isolatedFile = addFile(db, 'src/lib/isolated.ts');
    addSymbol(db, isolatedFile, 'lonely');

    const page = deadCode(db);

    expect(page.total).toBe(0);
    expect(page.items).toEqual([]);
  });
});

describe('findCycles (task 3.2)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeRefDb();
  });

  afterEach(() => {
    db.close();
  });

  it('reports a two-file import cycle once, canonicalised by sorted path', () => {
    // Insert in reverse path order so canonicalisation is observable.
    const b = addFile(db, 'src/b.ts');
    const a = addFile(db, 'src/a.ts');
    addImport(db, a, b);
    addImport(db, b, a);

    const cycles = findCycles(db);

    expect(cycles).toEqual([{ files: ['src/a.ts', 'src/b.ts'], kind: 'import' }]);
  });

  it('reports a self-import as a one-file cycle', () => {
    const file = addFile(db, 'src/self.ts');
    addImport(db, file, file);

    expect(findCycles(db)).toEqual([{ files: ['src/self.ts'], kind: 'import' }]);
  });

  it('reports no cycles for a DAG', () => {
    const a = addFile(db, 'src/a.ts');
    const b = addFile(db, 'src/b.ts');
    const c = addFile(db, 'src/c.ts');
    addImport(db, a, b);
    addImport(db, b, c);

    expect(findCycles(db)).toEqual([]);
  });

  it('orders multiple cycles deterministically', () => {
    const n = addFile(db, 'src/n.ts');
    const m = addFile(db, 'src/m.ts');
    addImport(db, n, m);
    addImport(db, m, n);
    const b = addFile(db, 'src/b.ts');
    const a = addFile(db, 'src/a.ts');
    addImport(db, a, b);
    addImport(db, b, a);

    expect(findCycles(db).map((cycle) => cycle.files[0])).toEqual([
      'src/a.ts',
      'src/m.ts',
    ]);
  });
});

