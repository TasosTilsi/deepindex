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
import {
  impact,
  testsFor,
  deadCode,
  findCycles,
  hotspots,
  hotspotRank,
  architecture,
  coChange,
  similarSymbols,
} from '../src/graph/analysis.js';
import { CALL_REFERENCE_KINDS, weakerConfidence } from '../src/graph/taxonomy.js';
import { MAX_LIMIT } from '../src/graph/paging.js';

/**
 * The pre-optimization algorithm, kept verbatim enough to prove the per-frontier
 * query returns the same values: load every call ref once, then BFS with the same
 * weakest-link accumulation, ordering and depth/limit caps.
 */
function referenceTransitive(
  db: Database.Database,
  startId: number,
  depth: number
): {
  total: number;
  byDepth: { depth: number; ids: number[] }[];
  omitted: number;
  confidence: string;
} {
  const placeholders = CALL_REFERENCE_KINDS.map(() => '?').join(', ');
  const rows = db
    .prepare(
      `SELECT from_symbol_id AS source, target_symbol_id AS target,
              confidence
         FROM symbol_refs
        WHERE from_symbol_id IS NOT NULL
          AND target_symbol_id IS NOT NULL
          AND from_symbol_id != target_symbol_id
          AND kind IN (${placeholders})
        ORDER BY target_symbol_id ASC, from_symbol_id ASC, id ASC`
    )
    .all(...CALL_REFERENCE_KINDS) as { source: number; target: number; confidence: string }[];

  const incoming = new Map<number, Map<number, string>>();
  for (const row of rows) {
    let bySource = incoming.get(row.target);
    if (bySource === undefined) {
      bySource = new Map();
      incoming.set(row.target, bySource);
    }
    const previous = bySource.get(row.source);
    bySource.set(
      row.source,
      previous === undefined ? row.confidence : weakerConfidence(previous, row.confidence)
    );
  }

  const pathOf = db.prepare(
    'SELECT f.path FROM symbols s JOIN files f ON f.id = s.file_id WHERE s.id = ?'
  );
  const byDepth: { depth: number; ids: number[] }[] = [];
  const seen = new Set<number>([startId]);
  let weakest = 'exact';
  let frontier: number[] = [startId];
  for (let level = 1; level <= depth; level++) {
    const next = new Map<number, string>();
    for (const target of frontier) {
      const bySource = incoming.get(target);
      if (bySource === undefined) continue;
      for (const source of [...bySource.keys()].sort((a, b) => a - b)) {
        if (seen.has(source)) continue;
        const confidence = bySource.get(source)!;
        const previous = next.get(source);
        next.set(source, previous === undefined ? confidence : weakerConfidence(previous, confidence));
      }
    }
    if (next.size === 0) break;
    for (const confidence of next.values()) weakest = weakerConfidence(weakest, confidence);
    const ids = [...next.keys()].sort((a, b) => {
      const pa = (pathOf.get(a) as { path: string }).path;
      const pb = (pathOf.get(b) as { path: string }).path;
      return pa !== pb ? (pa < pb ? -1 : 1) : a - b;
    });
    for (const id of next.keys()) seen.add(id);
    if (ids.length > 0) byDepth.push({ depth: level, ids });
    frontier = [...next.keys()];
  }

  const flattened = byDepth.flatMap((group) => group.ids);
  const kept = flattened.slice(0, MAX_LIMIT);
  const capped: { depth: number; ids: number[] }[] = [];
  let consumed = 0;
  for (const group of byDepth) {
    if (consumed >= kept.length) break;
    const take = Math.min(group.ids.length, kept.length - consumed);
    if (take > 0) capped.push({ depth: group.depth, ids: group.ids.slice(0, take) });
    consumed += take;
  }
  const total = seen.size - 1;
  return {
    total,
    byDepth: capped,
    omitted: total - kept.length,
    confidence: weakest === 'exact' ? 'exact' : 'heuristic',
  };
}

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
    const fileIds: number[] = [];
    for (let i = 1; i <= 12; i++) {
      const file = addFile(db, `src/chain/level${String(i).padStart(2, '0')}.ts`);
      fileIds.push(file);
      ids.push(addSymbol(db, file, `level${i}`));
    }
    for (let i = 0; i < ids.length; i++) {
      addRef(db, fileIds[i]!, i === 0 ? target : ids[i - 1]!, {
        name: i === 0 ? 'zero' : `level${i}`,
        fromSymbolId: ids[i]!,
      });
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

  it('propagates heuristic confidence through transitive callers', () => {
    const targetFile = addFile(db, 'src/lib/target.ts');
    const target = addSymbol(db, targetFile, 'target');
    const aFile = addFile(db, 'src/app/a.ts');
    const a = addSymbol(db, aFile, 'a');
    const bFile = addFile(db, 'src/app/b.ts');
    const b = addSymbol(db, bFile, 'b');

    addRef(db, aFile, target, {
      name: 'target',
      fromSymbolId: a,
      confidence: 'exact',
    });
    addRef(db, bFile, a, {
      name: 'a',
      fromSymbolId: b,
      confidence: 'heuristic',
    });

    const report = impact(db, 'target', { depth: 2, includeTests: false });

    expect(report!.directCallers.map((c) => c.confidence)).toEqual(['exact']);
    expect(report!.transitiveCallers.byDepth[1]!.symbols.map((s) => s.name)).toEqual([
      'b',
    ]);
    expect(report!.confidence).toBe('heuristic');
  });

  it('terminates on a cyclic call graph', () => {
    const targetFile = addFile(db, 'src/lib/target.ts');
    const target = addSymbol(db, targetFile, 'target');
    const aFile = addFile(db, 'src/app/a.ts');
    const a = addSymbol(db, aFile, 'a');
    const bFile = addFile(db, 'src/app/b.ts');
    const b = addSymbol(db, bFile, 'b');

    addRef(db, aFile, target, { name: 'target', fromSymbolId: a });
    addRef(db, bFile, a, { name: 'a', fromSymbolId: b });
    addRef(db, aFile, b, { name: 'b', fromSymbolId: a });

    const report = impact(db, 'target', { depth: 10, includeTests: false });

    expect(report!.transitiveCallers.total).toBe(2);
    expect(report!.transitiveCallers.byDepth.map((g) => g.depth)).toEqual([1, 2]);
    expect(report!.transitiveCallers.byDepth[1]!.symbols.map((s) => s.name)).toEqual([
      'b',
    ]);
  });

  it('returns null for ambiguous targets', () => {
    const a = addFile(db, 'src/a.ts');
    const b = addFile(db, 'src/b.ts');
    addSymbol(db, a, 'dup');
    addSymbol(db, b, 'dup');

    expect(impact(db, 'dup')).toBeNull();
  });

  it('classifies crossModule from uncapped transitive callers beyond the 200 cap', () => {
    const targetFile = addFile(db, 'src/core/target.ts');
    const target = addSymbol(db, targetFile, 'target');
    const callerIds: number[] = [];
    for (let i = 0; i < 250; i++) {
      const file = addFile(db, `src/core/c${String(i).padStart(3, '0')}.ts`);
      callerIds.push(addSymbol(db, file, `caller${String(i).padStart(3, '0')}`));
      addRef(db, file, target, {
        name: 'target',
        fromSymbolId: callerIds[i]!,
        line: 1,
      });
    }
    // A cross-module caller two hops out. The depth-1 bucket alone fills the 200 cap,
    // so this symbol is absent from byDepth but must still drive classification.
    const remoteFile = addFile(db, 'src/app/remote.ts');
    const remote = addSymbol(db, remoteFile, 'remote');
    addRef(db, remoteFile, callerIds[0]!, {
      name: 'caller000',
      fromSymbolId: remote,
      line: 1,
    });

    const report = impact(db, 'target', { includeTests: false });

    expect(report!.directCallers).toHaveLength(200);
    expect(report!.transitiveCallers.total).toBe(251);
    expect(report!.transitiveCallers.omitted).toBe(51);
    expect(report!.transitiveCallers.byDepth.flatMap((group) => group.symbols)).toHaveLength(200);
    expect(report!.transitiveCallers.byDepth.map((group) => group.depth)).toEqual([1]);
    expect(report!.crossModule).toBe(true);
    expect(report!.breakingChange).toBe('likely');
  });

  it('caps direct, transitive and affected-file lists at 200 with truthful totals', () => {
    const targetFile = addFile(db, 'src/target.ts');
    const target = addSymbol(db, targetFile, 'target');
    for (let i = 0; i < 250; i++) {
      const suffix = String(i).padStart(3, '0');
      const file = addFile(db, `src/callers/c${suffix}.ts`);
      const caller = addSymbol(db, file, `caller${suffix}`);
      addRef(db, file, target, { name: 'target', fromSymbolId: caller, line: 1 });
    }

    const report = impact(db, 'target', { includeTests: false });

    expect(report).not.toBeNull();
    expect(report!.directCallers).toHaveLength(200);
    expect(report!.directCallersTotal).toBe(250);
    // The same direct callers are the depth-1 frontier of the transitive walk.
    expect(report!.transitiveCallers.byDepth.flatMap((group) => group.symbols)).toHaveLength(200);
    expect(report!.transitiveCallers.byDepth.map((group) => group.depth)).toEqual([1]);
    expect(report!.transitiveCallers.total).toBe(250);
    expect(report!.transitiveCallers.omitted).toBe(50);
    expect(report!.affectedFiles).toHaveLength(200);
    expect(report!.affectedFilesTotal).toBe(250);
  });

  it('excludes a self-reference from direct and transitive callers', () => {
    const file = addFile(db, 'src/lib/recur.ts');
    const recur = addSymbol(db, file, 'recur');
    addRef(db, file, recur, { name: 'recur', fromSymbolId: recur });

    const report = impact(db, 'recur', { includeTests: false });

    expect(report).not.toBeNull();
    expect(report!.directCallers).toEqual([]);
    expect(report!.directCallersTotal).toBe(0);
    expect(report!.transitiveCallers.total).toBe(0);
  });
});

describe('impact transitive callers: per-frontier query equivalence', () => {
  let db: Database.Database;
  let ids: Record<'a' | 'b' | 'c' | 'd' | 'e', number>;

  beforeEach(() => {
    db = makeRefDb();
    const files = ['a', 'b', 'c', 'd', 'e'].map((name) => addFile(db, `src/${name}.ts`));
    ids = {
      a: addSymbol(db, files[0]!, 'a'),
      b: addSymbol(db, files[1]!, 'b'),
      c: addSymbol(db, files[2]!, 'c'),
      d: addSymbol(db, files[3]!, 'd'),
      e: addSymbol(db, files[4]!, 'e'),
    };
    // A chain with a cycle, mixed confidence, a non-call kind and a self-reference.
    addRef(db, files[1]!, ids.a, { name: 'a', fromSymbolId: ids.b, confidence: 'exact' });
    addRef(db, files[2]!, ids.b, { name: 'b', fromSymbolId: ids.c, confidence: 'heuristic' });
    addRef(db, files[2]!, ids.a, { name: 'a', fromSymbolId: ids.c, confidence: 'exact' });
    addRef(db, files[3]!, ids.c, { name: 'c', fromSymbolId: ids.d, confidence: 'heuristic' });
    addRef(db, files[0]!, ids.d, { name: 'd', fromSymbolId: ids.a, confidence: 'exact' });
    addRef(db, files[4]!, ids.a, { name: 'a', fromSymbolId: ids.e, confidence: 'exact' });
    addRef(db, files[4]!, ids.a, {
      name: 'a',
      kind: 'reference',
      fromSymbolId: ids.e,
      confidence: 'exact',
    });
    addRef(db, files[0]!, ids.a, { name: 'a', fromSymbolId: ids.a });
    addRef(db, files[4]!, ids.a, { name: 'a', fromSymbolId: null });
  });

  afterEach(() => {
    db.close();
  });

  it('matches the former full-table BFS for every symbol', () => {
    for (const name of ['a', 'b', 'c', 'd', 'e'] as const) {
      const report = impact(db, name, { depth: 3, includeTests: false })!;
      const expected = referenceTransitive(db, report.symbol.id, 3);
      expect({
        total: report.transitiveCallers.total,
        byDepth: report.transitiveCallers.byDepth.map((group) => ({
          depth: group.depth,
          ids: group.symbols.map((symbol) => symbol.id),
        })),
        omitted: report.transitiveCallers.omitted,
      }).toEqual({
        total: expected.total,
        byDepth: expected.byDepth,
        omitted: expected.omitted,
      });
      expect(report.confidence).toBe(expected.confidence);
    }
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

    expect(page.total).toBe(2);
    expect(page.omitted).toBe(0);
    expect(page.items).toHaveLength(2);
    expect(page.items.map((item) => item.symbols[0]!.name)).toEqual([
      'orphan',
      'zzOrphan',
    ]);
    expect(page.items.map((item) => item.symbols[0]!.path)).toEqual([
      'src/lib/live.ts',
      'src/lib/zz.ts',
    ]);
    expect(page.items.every((item) => item.symbols.length === 1)).toBe(true);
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

    // `index.d.ts` uses the first dot segment as its entry stem.
    const dtsFile = addFile(db, 'src/types/index.d.ts');
    addSymbol(db, dtsFile, 'DtsType');
    addImport(db, consumerFile, dtsFile);

    // Route/handler directory conventions.
    const routesFile = addFile(db, 'src/routes/api.ts');
    addSymbol(db, routesFile, 'routed');
    addImport(db, consumerFile, routesFile);
    const handlersFile = addFile(db, 'src/handlers/h.ts');
    addSymbol(db, handlersFile, 'handled');
    addImport(db, consumerFile, handlersFile);

    // Never imported: an entry surface, not a dead-code finding.
    const isolatedFile = addFile(db, 'src/lib/isolated.ts');
    addSymbol(db, isolatedFile, 'lonely');

    const page = deadCode(db);

    expect(page.total).toBe(0);
    expect(page.items).toEqual([]);
  });

  it('reports a recursive exported function with no other callers as dead', () => {
    const file = addFile(db, 'src/lib/recur.ts');
    const recur = addSymbol(db, file, 'recur');
    const consumerFile = addFile(db, 'src/app/consumer.ts');
    addSymbol(db, consumerFile, 'consumer');
    addImport(db, consumerFile, file);
    // The only reference is the function calling itself; that is not external use.
    addRef(db, file, recur, { name: 'recur', fromSymbolId: recur });

    const page = deadCode(db);

    expect(page.items.map((item) => item.symbols[0]!.name)).toEqual(['recur']);
  });

  it('pages per dead symbol, not per group', () => {
    const consumerFile = addFile(db, 'src/app/consumer.ts');
    addSymbol(db, consumerFile, 'consumer');
    for (const name of ['a', 'b', 'c']) {
      const file = addFile(db, `src/lib/${name}.ts`);
      addSymbol(db, file, name);
      addImport(db, consumerFile, file);
    }

    const first = deadCode(db, { limit: 2 });
    expect(first.total).toBe(3);
    expect(first.items).toHaveLength(2);
    expect(first.items.map((item) => item.symbols[0]!.name)).toEqual(['a', 'b']);
    expect(first.omitted).toBe(1);

    const last = deadCode(db, { limit: 2, offset: 2 });
    expect(last.total).toBe(3);
    expect(last.items).toHaveLength(1);
    expect(last.items[0]!.symbols[0]!.name).toBe('c');
    expect(last.omitted).toBe(2);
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

  it('pages cycles past the 200-cycle limit by offset', () => {
    for (let i = 0; i < 250; i++) {
      const dir = `src/c${String(i).padStart(3, '0')}`;
      const a = addFile(db, `${dir}/a.ts`);
      const b = addFile(db, `${dir}/b.ts`);
      addImport(db, a, b);
      addImport(db, b, a);
    }

    const page = findCycles(db, { limit: 20, offset: 200 });

    // The loop inserts c000..c249 in path order, so the sorted cycle list is
    // deterministic: offset 200 starts at c200, and the page is contiguous
    // through its last element c219.
    const expected = Array.from({ length: 20 }, (_, i) => {
      const dir = `src/c${String(200 + i).padStart(3, '0')}`;
      return [`${dir}/a.ts`, `${dir}/b.ts`];
    });
    expect(page.map((cycle) => cycle.files)).toEqual(expected);
  });

  it('returns a short final page when the offset window runs past the end', () => {
    for (let i = 0; i < 200; i++) {
      const dir = `src/c${String(i).padStart(3, '0')}`;
      const a = addFile(db, `${dir}/a.ts`);
      const b = addFile(db, `${dir}/b.ts`);
      addImport(db, a, b);
      addImport(db, b, a);
    }

    const page = findCycles(db, { limit: 20, offset: 190 });

    // c190..c199 are the final 10 cycles: the full-window equality also pins that
    // the last element is c199, so no separate last-element assertion is needed.
    const expected = Array.from({ length: 10 }, (_, i) => {
      const dir = `src/c${String(190 + i).padStart(3, '0')}`;
      return [`${dir}/a.ts`, `${dir}/b.ts`];
    });
    expect(page.map((cycle) => cycle.files)).toEqual(expected);
  });
});

describe('hotspots (task 3.3)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeRefDb();
  });

  afterEach(() => {
    db.close();
  });

  it('scores fanIn * complexity * (1 + churn) and orders by score, path, id', () => {
    const aFile = addFile(db, 'src/a.ts');
    const a = addSymbol(db, aFile, 'a');
    const bFile = addFile(db, 'src/b.ts');
    const b = addSymbol(db, bFile, 'b');
    addSymbol(db, addFile(db, 'src/c.ts'), 'c');
    const x = addSymbol(db, addFile(db, 'src/x.ts'), 'x');
    const y = addSymbol(db, addFile(db, 'src/y.ts'), 'y');

    addEdge(db, x, a, 'calls');
    addEdge(db, y, a, 'extends');
    addEdge(db, x, b, 'calls');
    db.prepare('UPDATE symbols SET complexity = ? WHERE id IN (?, ?)').run(5, a, b);
    addCommitFile(db, 'c1', aFile, '2024-01-01');
    addCommitFile(db, 'c2', bFile, '2024-01-02');
    addCommitFile(db, 'c3', bFile, '2024-01-03');

    const page = hotspots(db);

    expect(page.total).toBe(5);
    expect(page.items.map((h) => [h.symbol.name, h.score])).toEqual([
      ['a', 20],
      ['b', 15],
      ['c', 0],
      ['x', 0],
      ['y', 0],
    ]);
    expect(page.items[0]).toMatchObject({ fanIn: 2, complexity: 5, churn: 1 });
    expect(page.items[1]).toMatchObject({ fanIn: 1, complexity: 5, churn: 2 });
  });

  it('pages truthfully', () => {
    for (let i = 0; i < 5; i++) {
      addSymbol(db, addFile(db, `src/f${i}.ts`), `f${i}`);
    }

    const page = hotspots(db, { limit: 2, offset: 1 });

    expect(page.total).toBe(5);
    expect(page.items).toHaveLength(2);
    expect(page.omitted).toBe(3);
  });

  it('hotspotRank matches the paginated ranking and the top-decile cutoff', () => {
    const files: number[] = [];
    const ids: number[] = [];
    for (let i = 0; i < 15; i++) {
      const file = addFile(db, `src/f${String(i).padStart(2, '0')}.ts`);
      files.push(file);
      ids.push(addSymbol(db, file, `f${i}`));
    }
    ids.forEach((id, i) =>
      db.prepare('UPDATE symbols SET complexity = ? WHERE id = ?').run(i % 4, id)
    );
    addEdge(db, ids[5]!, ids[0]!, 'calls');
    addEdge(db, ids[6]!, ids[0]!, 'calls');
    addEdge(db, ids[7]!, ids[1]!, 'calls');
    addCommitFile(db, 'c1', files[0]!, '2024-01-01');
    addCommitFile(db, 'c2', files[1]!, '2024-01-02');

    const total = 15;
    const threshold = Math.max(1, Math.ceil(total * 0.1));
    const all = hotspots(db, { limit: 200 });

    expect(all.total).toBe(total);
    for (const [index, hotspot] of all.items.entries()) {
      const ranked = hotspotRank(db, hotspot.symbol.id);
      expect(ranked).toEqual({ rank: index + 1, score: hotspot.score });
      // The page loop this replaced asked exactly this question.
      const page = hotspots(db, { limit: threshold });
      const expectedTop = page.items.some(
        (row) => row.symbol.id === hotspot.symbol.id && row.score > 0
      );
      expect(ranked!.score > 0 && ranked!.rank <= threshold).toBe(expectedTop);
    }
    expect(all.items.some((row) => row.score > 0)).toBe(true);
    expect(all.items.some((row) => row.score === 0)).toBe(true);
  });
});

describe('architecture (task 3.3)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeRefDb();
  });

  afterEach(() => {
    db.close();
  });

  function fixture(): void {
    const aFile = addFile(db, 'src/app/a.ts');
    addSymbol(db, aFile, 'a');
    const bFile = addFile(db, 'src/lib/b.ts');
    addSymbol(db, bFile, 'b');
    const cFile = addFile(db, 'src/core/c.ts');
    addSymbol(db, cFile, 'c');
    const mainFile = addFile(db, 'src/main.ts');
    addSymbol(db, mainFile, 'boot');
    addSymbol(db, mainFile, 'internal', { exported: false });
    addSymbol(db, addFile(db, 'src/isolated.ts'), 'iso');
    // A root-level file exercises the `.` module rollup.
    addSymbol(db, addFile(db, 'root.ts'), 'rootHelper', { exported: false });
    addImport(db, aFile, bFile);
    addImport(db, bFile, cFile);
  }

  it('reports file import edges, module rollups and entry points', () => {
    fixture();

    const report = architecture(db);

    expect(report.files).toEqual([
      { path: 'src/app/a.ts', imports: ['src/lib/b.ts'] },
      { path: 'src/lib/b.ts', imports: ['src/core/c.ts'] },
    ]);
    expect(report.modules).toEqual([
      { name: '.', files: 1, outgoing: 0, incoming: 0 },
      { name: 'src', files: 2, outgoing: 0, incoming: 0 },
      { name: 'src/app', files: 1, outgoing: 1, incoming: 0 },
      { name: 'src/core', files: 1, outgoing: 0, incoming: 1 },
      { name: 'src/lib', files: 1, outgoing: 1, incoming: 1 },
    ]);
    expect(report.entryPoints.map((s) => s.path)).toEqual([
      'src/app/a.ts',
      'src/isolated.ts',
      'src/main.ts',
    ]);
  });

  it('applies the limit per category', () => {
    fixture();

    const report = architecture(db, { limit: 1 });

    expect(report.files).toHaveLength(1);
    expect(report.modules).toHaveLength(1);
    expect(report.entryPoints).toHaveLength(1);
  });

  it('excludes test files from entry points', () => {
    addSymbol(db, addFile(db, 'tests/helper.ts'), 'helperExport');

    expect(architecture(db).entryPoints).toEqual([]);
  });

  it('treats index.d.ts stems and routes/handlers directories as entry files', () => {
    const consumerFile = addFile(db, 'src/app/c.ts');
    const dtsFile = addFile(db, 'src/types/index.d.ts');
    addSymbol(db, dtsFile, 'DtsType');
    addImport(db, consumerFile, dtsFile);
    const routesFile = addFile(db, 'src/routes/api.ts');
    addSymbol(db, routesFile, 'routed');
    addImport(db, consumerFile, routesFile);
    const handlersFile = addFile(db, 'src/handlers/h.ts');
    addSymbol(db, handlersFile, 'handled');
    addImport(db, consumerFile, handlersFile);

    const report = architecture(db);

    expect(report.entryPoints.map((s) => s.name)).toEqual([
      'handled',
      'routed',
      'DtsType',
    ]);
  });
});

describe('coChange (task 3.3)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeRefDb();
  });

  afterEach(() => {
    db.close();
  });

  function fixture(): void {
    const a = addFile(db, 'src/app/a.ts');
    const b = addFile(db, 'src/app/b.ts');
    const c = addFile(db, 'src/core/c.ts');
    addCommitFile(db, 'c1', a, '2024-01-01');
    addCommitFile(db, 'c1', b, '2024-01-01');
    addCommitFile(db, 'c2', a, '2024-01-02');
    addCommitFile(db, 'c2', b, '2024-01-02');
    addCommitFile(db, 'c3', a, '2024-01-03');
    addCommitFile(db, 'c3', b, '2024-01-03');
    addCommitFile(db, 'c3', c, '2024-01-03');
    addCommitFile(db, 'c4', a, '2024-01-04');
  }

  it('counts co-occurrences with the default threshold of 3 and computes support', () => {
    fixture();

    const page = coChange(db, 'src/app/a.ts');

    expect(page.total).toBe(1);
    expect(page.omitted).toBe(0);
    expect(page.items).toEqual([
      { path: 'src/app/b.ts', count: 3, support: 0.75 },
    ]);
  });

  it('honours minCount, ordering and paging', () => {
    fixture();

    const all = coChange(db, 'src/app/a.ts', { minCount: 1 });
    expect(all.total).toBe(2);
    expect(all.items).toEqual([
      { path: 'src/app/b.ts', count: 3, support: 0.75 },
      { path: 'src/core/c.ts', count: 1, support: 0.25 },
    ]);

    const first = coChange(db, 'src/app/a.ts', { minCount: 1, limit: 1 });
    expect(first.total).toBe(2);
    expect(first.items).toEqual([{ path: 'src/app/b.ts', count: 3, support: 0.75 }]);
    expect(first.omitted).toBe(1);
  });

  it('returns an empty page for an unknown file', () => {
    fixture();

    expect(coChange(db, 'src/missing.ts')).toEqual({
      total: 0,
      items: [],
      omitted: 0,
    });
  });

  it('returns an empty page (support 0, never NaN) for a file with no commits', () => {
    addFile(db, 'src/app/quiet.ts');

    const page = coChange(db, 'src/app/quiet.ts');

    expect(page).toEqual({ total: 0, items: [], omitted: 0 });
  });
});

describe('similarSymbols (task 3.4)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeRefDb();
  });

  afterEach(() => {
    db.close();
  });

  function addFingerprint(symbolId: number, hash: string): void {
    db.prepare(
      'INSERT INTO symbol_fingerprints (symbol_id, hash, token_count) VALUES (?, ?, ?)'
    ).run(symbolId, hash, 10);
  }

  function fixture(): number {
    const target = addSymbol(db, addFile(db, 'src/a.ts'), 'target');
    addFingerprint(target, '0000000000000000');
    addFingerprint(addSymbol(db, addFile(db, 'src/b.ts'), 'identical'), '0000000000000000');
    addFingerprint(addSymbol(db, addFile(db, 'src/aa.ts'), 'nearA'), '0000000000000001');
    addFingerprint(addSymbol(db, addFile(db, 'src/c.ts'), 'nearC'), '0000000000000001');
    addFingerprint(addSymbol(db, addFile(db, 'src/far.ts'), 'far'), 'ffffffffffffffff');
    addFingerprint(addSymbol(db, addFile(db, 'src/below.ts'), 'below'), '00000000000fffff');
    return target;
  }

  it('scores identical and one-bit-different hashes and excludes the target', () => {
    fixture();

    const page = similarSymbols(db, 'target');

    expect(page.total).toBe(3);
    expect(page.omitted).toBe(0);
    expect(page.items.map((hit) => [hit.symbol.name, hit.similarity])).toEqual([
      ['identical', 1],
      ['nearA', 63 / 64],
      ['nearC', 63 / 64],
    ]);
    expect(page.items.some((hit) => hit.symbol.name === 'target')).toBe(false);
  });

  it('honours a custom threshold and paging', () => {
    fixture();

    const strict = similarSymbols(db, 'target', { threshold: 0.99 });
    expect(strict.total).toBe(1);
    expect(strict.items.map((hit) => hit.symbol.name)).toEqual(['identical']);

    const loose = similarSymbols(db, 'target', { threshold: 0.68 });
    expect(loose.total).toBe(4);
    expect(loose.items.map((hit) => hit.symbol.name)).toContain('below');

    const first = similarSymbols(db, 'target', { limit: 2 });
    expect(first.total).toBe(3);
    expect(first.items).toHaveLength(2);
    expect(first.omitted).toBe(1);
  });

  it('pages the ranked list unchanged and loads full symbol rows for the page', () => {
    fixture();
    const full = similarSymbols(db, 'target');

    for (const offset of [0, 1, 2]) {
      const page = similarSymbols(db, 'target', { limit: 1, offset });
      expect(page.items).toEqual(full.items.slice(offset, offset + 1));
      expect(page.total).toBe(full.total);
      expect(page.omitted).toBe(full.total - page.items.length);
    }

    const first = similarSymbols(db, 'target', { limit: 1 });
    expect(first.items[0]!.symbol).toMatchObject({
      name: 'identical',
      path: 'src/b.ts',
      kind: 'function',
    });
  });

  it('skips malformed fingerprints and malformed targets', () => {
    const target = addSymbol(db, addFile(db, 'src/a.ts'), 'target');
    addFingerprint(target, '0000000000000000');
    addFingerprint(addSymbol(db, addFile(db, 'src/b.ts'), 'bad'), 'not-a-hash');
    addFingerprint(addSymbol(db, addFile(db, 'src/c.ts'), 'short'), '0123456789abcdef0');
    addFingerprint(addSymbol(db, addFile(db, 'src/d.ts'), 'good'), '0000000000000000');
    const badTarget = addSymbol(db, addFile(db, 'src/e.ts'), 'badTarget');
    addFingerprint(badTarget, 'zzzzzzzzzzzzzzzz');

    const page = similarSymbols(db, 'target');
    expect(page.items.map((hit) => hit.symbol.name)).toEqual(['good']);
    expect(similarSymbols(db, 'badTarget')).toEqual({
      total: 0,
      items: [],
      omitted: 0,
    });
  });

  it('returns an empty page for ambiguous, unknown and fingerprint-less targets', () => {
    const a = addFile(db, 'src/x.ts');
    const b = addFile(db, 'src/y.ts');
    addSymbol(db, a, 'dup');
    addSymbol(db, b, 'dup');
    addSymbol(db, a, 'noFingerprint');

    expect(similarSymbols(db, 'dup')).toEqual({ total: 0, items: [], omitted: 0 });
    expect(similarSymbols(db, 'missing')).toEqual({ total: 0, items: [], omitted: 0 });
    expect(similarSymbols(db, 'noFingerprint')).toEqual({
      total: 0,
      items: [],
      omitted: 0,
    });
  });
});

describe('schema support (task 3 review)', () => {
  it('indexes imports.resolved_file_id', () => {
    const db = makeRefDb();

    const rows = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_imports_resolved'"
      )
      .all();

    expect(rows).toEqual([{ name: 'idx_imports_resolved' }]);
    db.close();
  });

});

describe('deep import chains', () => {
  it('reports cycles on a chain deep enough to overflow a recursive Tarjan', () => {
    // Recursive Tarjan threw `RangeError: Maximum call stack size exceeded` between
    // 4,000 and 4,200 files in one import chain (measured).
    const db = makeRefDb();
    const files = 5_000;
    let previous = addFile(db, 'f0.ts');
    for (let index = 1; index < files; index++) {
      const current = addFile(db, `f${index}.ts`);
      addImport(db, previous, current);
      previous = current;
    }
    let cycles: ReturnType<typeof findCycles> = [];
    expect(() => {
      cycles = findCycles(db);
    }).not.toThrow();
    expect(cycles).toEqual([]);
    db.close();
  });
});
