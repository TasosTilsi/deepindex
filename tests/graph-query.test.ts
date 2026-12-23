import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import type { SymbolContext, SymbolDef, TargetResolution } from '../src/types.js';
import {
  makeRefDb,
  addFile,
  addSymbol,
  addRef,
  addEdge,
} from './helpers/ref-db.js';
import {
  findSymbols,
  resolveSymbolTarget,
  symbolContext,
  callers,
  callees,
  callPath,
} from '../src/graph/query.js';

describe('findSymbols (task 2.1)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeRefDb();
  });

  afterEach(() => {
    db.close();
  });

  it('ranks an exact name match before longer substring matches', () => {
    const a = addFile(db, 'src/a.ts');
    const b = addFile(db, 'src/b.ts');
    addSymbol(db, a, 'FooBar');
    addSymbol(db, b, 'Foo');

    const results = findSymbols(db, 'foo');

    expect(results.map((r) => r.name)).toEqual(['Foo', 'FooBar']);
  });

  it('ranks exported symbols before non-exported ones on ties', () => {
    // Same name and length; the non-exported file sorts earlier by path, so
    // only the exported tie-break can put the exported symbol first.
    const a = addFile(db, 'src/a.ts');
    const z = addFile(db, 'src/z.ts');
    addSymbol(db, a, 'Widget', { exported: false });
    addSymbol(db, z, 'Widget', { exported: true });

    const results = findSymbols(db, 'Widget');

    expect(results.map((r) => r.exported)).toEqual([true, false]);
    expect(results.map((r) => r.path)).toEqual(['src/z.ts', 'src/a.ts']);
  });

  it('pages deterministically with limit/offset and pages do not overlap', () => {
    for (let i = 0; i < 5; i++) {
      const id = addFile(db, `src/f${i}.ts`);
      addSymbol(db, id, 'Alpha');
    }

    const first = findSymbols(db, 'Alpha', { limit: 2, offset: 0 });
    const second = findSymbols(db, 'Alpha', { limit: 2, offset: 2 });
    const all = findSymbols(db, 'Alpha');

    expect(first.map((r) => r.id)).toHaveLength(2);
    expect(second.map((r) => r.id)).toHaveLength(2);
    expect(all.map((r) => r.id).slice(0, 2)).toEqual(first.map((r) => r.id));
    expect(all.map((r) => r.id).slice(2, 4)).toEqual(second.map((r) => r.id));

    const overlap = first.filter((r) => second.some((s) => s.id === r.id));
    expect(overlap).toEqual([]);
  });

  it('filters by kind', () => {
    const a = addFile(db, 'src/a.ts');
    addSymbol(db, a, 'Thing', { kind: 'function' });
    addSymbol(db, a, 'Thing', { kind: 'class' });
    addSymbol(db, a, 'Thing', { kind: 'method' });

    const results = findSymbols(db, 'Thing', { kind: 'class' });

    expect(results).toHaveLength(1);
    expect(results[0]!.kind).toBe('class');
  });

  it('filters to exported symbols only', () => {
    const a = addFile(db, 'src/a.ts');
    addSymbol(db, a, 'Shown', { exported: true });
    addSymbol(db, a, 'Hidden', { exported: false });

    const results = findSymbols(db, 'Shown', { exportedOnly: true });
    const hidden = findSymbols(db, 'Hidden', { exportedOnly: true });

    expect(results.map((r) => r.name)).toEqual(['Shown']);
    expect(hidden).toEqual([]);
  });

  it('filters by path prefix, matching a prefix rather than a substring', () => {
    const src = addFile(db, 'src/core/a.ts');
    const tests = addFile(db, 'tests/a.ts');
    const nested = addFile(db, 'lib/src/a.ts');
    addSymbol(db, src, 'Target');
    addSymbol(db, tests, 'Target');
    addSymbol(db, nested, 'Target');

    const results = findSymbols(db, 'Target', { pathPrefix: 'src/' });

    expect(results.map((r) => r.path)).toEqual(['src/core/a.ts']);
  });

  it('escapes % wildcards in the query', () => {
    const a = addFile(db, 'src/a.ts');
    addSymbol(db, a, 'a%b');
    addSymbol(db, a, 'aXXb');

    const results = findSymbols(db, 'a%b');

    expect(results.map((r) => r.name)).toEqual(['a%b']);
  });

  it('escapes _ wildcards in the query', () => {
    const a = addFile(db, 'src/a.ts');
    addSymbol(db, a, 'a_b');
    addSymbol(db, a, 'axb');

    const results = findSymbols(db, 'a_b');

    expect(results.map((r) => r.name)).toEqual(['a_b']);
  });

  it('escapes backslashes in the query', () => {
    const a = addFile(db, 'src/a.ts');
    addSymbol(db, a, 'a\\b');
    addSymbol(db, a, 'axb');

    const results = findSymbols(db, 'a\\b');

    expect(results.map((r) => r.name)).toEqual(['a\\b']);
  });

  it('returns an empty array for an empty or whitespace-only query', () => {
    const a = addFile(db, 'src/a.ts');
    addSymbol(db, a, 'Anything');

    expect(findSymbols(db, '')).toEqual([]);
    expect(findSymbols(db, '   ')).toEqual([]);
    expect(findSymbols(db, '\t\n')).toEqual([]);
  });

  it('falls back to defaults for invalid limit/offset', () => {
    for (let i = 0; i < 25; i++) {
      const id = addFile(db, `src/f${String(i).padStart(2, '0')}.ts`);
      addSymbol(db, id, `Item${String(i).padStart(2, '0')}`);
    }

    const results = findSymbols(db, 'Item', {
      limit: Number.NaN,
      offset: -1,
    });

    // Default limit is 20 and a negative offset falls back to 0.
    expect(results).toHaveLength(20);
    expect(results[0]!.name).toBe('Item00');
  });

  it('treats a non-finite limit as invalid', () => {
    for (let i = 0; i < 25; i++) {
      const id = addFile(db, `src/inf${i}.ts`);
      addSymbol(db, id, `Inf${i}`);
    }

    const results = findSymbols(db, 'Inf', { limit: Number.POSITIVE_INFINITY });

    expect(results).toHaveLength(20);
  });

  it('clamps a huge limit to a sane maximum', () => {
    for (let i = 0; i < 210; i++) {
      const id = addFile(db, `src/huge${String(i).padStart(3, '0')}.ts`);
      addSymbol(db, id, `Huge${String(i).padStart(3, '0')}`);
    }

    const results = findSymbols(db, 'Huge', { limit: 1_000_000 });

    expect(results).toHaveLength(200);
  });

  it('selects the SymbolDef shape, including the joined path', () => {
    const a = addFile(db, 'src/shape.ts');
    addSymbol(db, a, 'Shape', {
      kind: 'interface',
      startLine: 10,
      endLine: 20,
      exported: false,
    });

    const [result] = findSymbols(db, 'Shape');

    expect(result).toMatchObject({
      name: 'Shape',
      kind: 'interface',
      path: 'src/shape.ts',
      startLine: 10,
      endLine: 20,
      exported: false,
    });
    expect(typeof result!.id).toBe('number');
    expect(typeof result!.docstring).toBe('string');
  });

  it('returns results in a deterministic order across repeated calls', () => {
    const a = addFile(db, 'src/a.ts');
    const b = addFile(db, 'src/b.ts');
    addSymbol(db, a, 'Bar');
    addSymbol(db, b, 'BarBaz');
    addSymbol(db, a, 'BarQux', { exported: false });

    const first = findSymbols(db, 'bar');
    const second = findSymbols(db, 'bar');

    expect(second).toEqual(first);
  });
});

// ---------------------------------------------------------------------------
// Task 2.2: target resolution, symbol context, callers and callees.
// ---------------------------------------------------------------------------

function expectSymbol(res: TargetResolution): SymbolDef {
  if (res.kind !== 'symbol') throw new Error(`expected a symbol, got ${res.kind}`);
  return res.symbol;
}

function expectContext(res: ReturnType<typeof symbolContext>): SymbolContext {
  if (res === null) throw new Error('expected a symbol context, got null');
  if ('error' in res) throw new Error(`expected a symbol context, got ${res.error}`);
  return res;
}

describe('resolveSymbolTarget', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeRefDb();
  });

  afterEach(() => {
    db.close();
  });

  it('resolves a numeric id, a decimal string and a #-prefixed id', () => {
    const a = addFile(db, 'src/a.ts');
    const id = addSymbol(db, a, 'Alpha');

    expect(expectSymbol(resolveSymbolTarget(db, id)).id).toBe(id);
    expect(expectSymbol(resolveSymbolTarget(db, String(id))).id).toBe(id);
    expect(expectSymbol(resolveSymbolTarget(db, `#${id}`)).id).toBe(id);
  });

  it('returns not-found for an unknown or malformed id', () => {
    expect(resolveSymbolTarget(db, 9999)).toEqual({ kind: 'not-found' });
    expect(resolveSymbolTarget(db, '#9999')).toEqual({ kind: 'not-found' });
    expect(resolveSymbolTarget(db, '12.5')).toEqual({ kind: 'not-found' });
  });

  it('resolves path-qualified targets on : and #, splitting on the last separator', () => {
    const a = addFile(db, 'src/a.ts');
    const b = addFile(db, 'src/dir/b.ts');
    addSymbol(db, a, 'helper');
    const id = addSymbol(db, b, 'helper');

    expect(expectSymbol(resolveSymbolTarget(db, 'src/dir/b.ts:helper')).id).toBe(id);
    expect(expectSymbol(resolveSymbolTarget(db, 'src/dir/b.ts#helper')).id).toBe(id);
    expect(expectSymbol(resolveSymbolTarget(db, 'src/a.ts:helper')).id).not.toBe(id);
    expect(resolveSymbolTarget(db, 'src/missing.ts:helper')).toEqual({ kind: 'not-found' });
  });

  it('resolves a bare name exactly first, then case-insensitively', () => {
    const a = addFile(db, 'src/a.ts');
    const id = addSymbol(db, a, 'Helper');

    expect(expectSymbol(resolveSymbolTarget(db, 'Helper')).id).toBe(id);
    expect(expectSymbol(resolveSymbolTarget(db, 'helper')).id).toBe(id);
  });

  it('prefers an exact-case definition over different-case definitions of the same name', () => {
    const a = addFile(db, 'src/a.ts');
    const lower = addSymbol(db, a, 'helper');
    addSymbol(db, a, 'Helper', { startLine: 10, endLine: 11 });

    expect(expectSymbol(resolveSymbolTarget(db, 'helper')).id).toBe(lower);
  });

  it('returns ambiguous candidates rather than silently picking a duplicate bare name', () => {
    const a = addFile(db, 'src/a.ts');
    const z = addFile(db, 'src/z.ts');
    addSymbol(db, a, 'Helper');
    addSymbol(db, z, 'Helper');

    const result = resolveSymbolTarget(db, 'Helper');

    expect(result.kind).toBe('ambiguous');
    if (result.kind !== 'ambiguous') throw new Error('expected ambiguous');
    expect(result.candidates.map((c) => c.path)).toEqual(['src/a.ts', 'src/z.ts']);
  });

  it('returns ambiguous when the case-insensitive fallback matches several definitions', () => {
    const a = addFile(db, 'src/a.ts');
    const z = addFile(db, 'src/z.ts');
    addSymbol(db, a, 'Helper');
    addSymbol(db, z, 'HELPER');

    const result = resolveSymbolTarget(db, 'helper');

    expect(result.kind).toBe('ambiguous');
    if (result.kind !== 'ambiguous') throw new Error('expected ambiguous');
    expect(result.candidates).toHaveLength(2);
  });

  it('resolves Class.method to the method nested inside the class span', () => {
    const a = addFile(db, 'src/a.ts');
    addSymbol(db, a, 'Service', { kind: 'class', startLine: 0, endLine: 20 });
    const method = addSymbol(db, a, 'run', { kind: 'method', startLine: 4, endLine: 9 });
    // A same-named free function outside the class must not be chosen.
    addSymbol(db, a, 'run', { kind: 'function', startLine: 30, endLine: 32 });

    expect(expectSymbol(resolveSymbolTarget(db, 'Service.run')).id).toBe(method);
  });

  it('does not resolve Class.method to a method of a nested class', () => {
    const a = addFile(db, 'src/a.ts');
    addSymbol(db, a, 'Outer', { kind: 'class', startLine: 0, endLine: 20 });
    addSymbol(db, a, 'Inner', { kind: 'class', startLine: 4, endLine: 9 });
    addSymbol(db, a, 'run', { kind: 'method', startLine: 5, endLine: 6 });

    // `run` belongs to Inner, not Outer: a convenience target must not claim it.
    expect(resolveSymbolTarget(db, 'Outer.run').kind).toBe('not-found');
  });

  it('returns ambiguous for Class.method when several classes provide the method', () => {
    const a = addFile(db, 'src/a.ts');
    const z = addFile(db, 'src/z.ts');
    addSymbol(db, a, 'Service', { kind: 'class', startLine: 0, endLine: 20 });
    addSymbol(db, z, 'Service', { kind: 'class', startLine: 0, endLine: 20 });
    addSymbol(db, a, 'run', { kind: 'method', startLine: 4, endLine: 9 });
    addSymbol(db, z, 'run', { kind: 'method', startLine: 4, endLine: 9 });

    expect(resolveSymbolTarget(db, 'Service.run').kind).toBe('ambiguous');
  });

  it('returns not-found for an unknown Class.method', () => {
    const a = addFile(db, 'src/a.ts');
    addSymbol(db, a, 'Service', { kind: 'class', startLine: 0, endLine: 20 });

    expect(resolveSymbolTarget(db, 'Service.missing')).toEqual({ kind: 'not-found' });
    expect(resolveSymbolTarget(db, 'Missing.run')).toEqual({ kind: 'not-found' });
  });

  it('falls back to a bare name for a single-dot Elixir module target', () => {
    const a = addFile(db, 'lib/app/web.ex');
    const id = addSymbol(db, a, 'App.Web', { kind: 'class', startLine: 0, endLine: 5 });

    // The dotted name is not `App` containing `Web`; it is one module name.
    expect(expectSymbol(resolveSymbolTarget(db, 'App.Web')).id).toBe(id);
  });

  it('still reports a missing dotted target as not-found after the fallback', () => {
    const a = addFile(db, 'lib/app/web.ex');
    addSymbol(db, a, 'App.Web', { kind: 'class', startLine: 0, endLine: 5 });

    expect(resolveSymbolTarget(db, 'App.Missing')).toEqual({ kind: 'not-found' });
  });
});

describe('symbolContext', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeRefDb();
  });

  afterEach(() => {
    db.close();
  });

  interface Fixture {
    caller: number;
    helper: number;
    duplicateHelper: number;
    util: number;
  }

  function buildFixture(): Fixture {
    const a = addFile(db, 'src/a.ts');
    const b = addFile(db, 'src/b.ts');
    const c = addFile(db, 'src/c.ts');
    const d = addFile(db, 'src/d.ts');
    const caller = addSymbol(db, a, 'caller', { kind: 'function', startLine: 0, endLine: 10 });
    const helper = addSymbol(db, b, 'helper', { kind: 'function', startLine: 0, endLine: 10 });
    const duplicateHelper = addSymbol(db, d, 'helper', {
      kind: 'function',
      startLine: 0,
      endLine: 2,
    });
    const util = addSymbol(db, c, 'util', { kind: 'function', startLine: 0, endLine: 5 });

    // caller -> helper: a call (caller/callee) and a read-only reference (usage only).
    addRef(db, a, helper, { name: 'helper', kind: 'call', fromSymbolId: caller, line: 3 });
    addRef(db, a, helper, { name: 'helper', kind: 'reference', fromSymbolId: caller, line: 5 });
    // helper -> util: one callee.
    addRef(db, b, util, { name: 'util', kind: 'call', fromSymbolId: helper, line: 4 });
    // An occurrence of the same name that resolved to nothing.
    addRef(db, c, null, { name: 'helper', kind: 'call', line: 7 });

    addEdge(db, caller, helper, 'calls');
    addEdge(db, helper, util, 'calls');

    return { caller, helper, duplicateHelper, util };
  }

  it('returns definitions, usages, callers and callees for a path-qualified target', () => {
    const ids = buildFixture();
    const context = expectContext(symbolContext(db, 'src/b.ts:helper'));

    expect(context.symbol.id).toBe(ids.helper);
    expect(context.definitions.map((s) => s.id)).toEqual([ids.helper, ids.duplicateHelper]);

    expect(context.usages.total).toBe(2);
    expect(context.usages.omitted).toBe(0);
    expect(context.usages.items.map((u) => u.line)).toEqual([3, 5]);
    expect(context.usages.items[0]).toMatchObject({
      path: 'src/a.ts',
      line: 3,
      col: 0,
      kind: 'call',
      confidence: 'exact',
      enclosing: { id: ids.caller, name: 'caller', path: 'src/a.ts' },
    });
    expect(context.usages.items[1]!.kind).toBe('reference');

    expect(context.callers.total).toBe(1);
    expect(context.callers.items[0]).toMatchObject({
      symbol: { id: ids.caller, name: 'caller', path: 'src/a.ts' },
      line: 3,
      confidence: 'exact',
      via: 'call',
    });

    expect(context.callees.total).toBe(1);
    expect(context.callees.items[0]).toMatchObject({
      symbol: { id: ids.util, name: 'util', path: 'src/c.ts' },
      line: 4,
      confidence: 'exact',
      via: 'call',
    });
  });

  it('excludes unresolved rows by default and includes same-name ones on request', () => {
    buildFixture();
    const without = expectContext(symbolContext(db, 'src/b.ts:helper'));
    const withUnresolved = expectContext(
      symbolContext(db, 'src/b.ts:helper', { includeUnresolved: true })
    );

    expect(without.usages.total).toBe(2);
    expect(withUnresolved.usages.total).toBe(3);
    expect(withUnresolved.usages.items.map((u) => u.path)).toEqual([
      'src/a.ts',
      'src/a.ts',
      'src/c.ts',
    ]);
    expect(withUnresolved.usages.items[2]).toMatchObject({
      path: 'src/c.ts',
      line: 7,
      kind: 'call',
      confidence: 'unresolved',
    });
    expect(withUnresolved.usages.items[2]!.enclosing).toBeUndefined();
  });

  it('returns ambiguity candidates instead of a context when the bare name is ambiguous', () => {
    const ids = buildFixture();
    const result = symbolContext(db, 'helper');

    expect(result).toEqual({
      error: 'ambiguous',
      candidates: expect.arrayContaining([
        expect.objectContaining({ id: ids.helper }),
        expect.objectContaining({ id: ids.duplicateHelper }),
      ]),
    });
  });

  it('returns null for an unknown target', () => {
    buildFixture();
    expect(symbolContext(db, 'does-not-exist')).toBeNull();
    expect(symbolContext(db, 9999)).toBeNull();
  });

  it('resolves the right definition among duplicates via a path-qualified target', () => {
    const ids = buildFixture();
    const context = expectContext(symbolContext(db, 'src/d.ts:helper'));

    expect(context.symbol.id).toBe(ids.duplicateHelper);
    // Usages are per-id: the duplicate definition has none.
    expect(context.usages.total).toBe(0);
    expect(context.callers.total).toBe(0);
    expect(context.callees.total).toBe(0);
  });
});

describe('symbolContext pagination', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeRefDb();
  });

  afterEach(() => {
    db.close();
  });

  it('pages each section independently and reports truthful totals', () => {
    const a = addFile(db, 'src/a.ts');
    const b = addFile(db, 'src/b.ts');
    const target = addSymbol(db, a, 'Target', { startLine: 0, endLine: 5 });
    const caller1 = addSymbol(db, b, 'caller1', { startLine: 0, endLine: 3 });
    const caller2 = addSymbol(db, b, 'caller2', { startLine: 5, endLine: 8 });
    const callee1 = addSymbol(db, b, 'callee1', { startLine: 10, endLine: 12 });
    const callee2 = addSymbol(db, b, 'callee2', { startLine: 14, endLine: 16 });

    addRef(db, b, target, { name: 'Target', kind: 'call', fromSymbolId: caller1, line: 1 });
    addRef(db, b, target, { name: 'Target', kind: 'call', fromSymbolId: caller2, line: 6 });
    addRef(db, a, callee1, { name: 'callee1', kind: 'call', fromSymbolId: target, line: 2 });
    addRef(db, a, callee2, { name: 'callee2', kind: 'call', fromSymbolId: target, line: 3 });

    const page = expectContext(
      symbolContext(db, target, { usageLimit: 1, callerLimit: 2, calleeLimit: 1 })
    );

    expect(page.usages.total).toBe(2);
    expect(page.usages.items).toHaveLength(1);
    expect(page.usages.omitted).toBe(1);
    expect(page.callers.total).toBe(2);
    expect(page.callers.items).toHaveLength(2);
    expect(page.callees.total).toBe(2);
    expect(page.callees.items).toHaveLength(1);
    expect(page.callees.omitted).toBe(1);
  });

  it('applies offset to each section independently', () => {
    const a = addFile(db, 'src/a.ts');
    const b = addFile(db, 'src/b.ts');
    const target = addSymbol(db, a, 'Target', { startLine: 0, endLine: 5 });
    const caller1 = addSymbol(db, b, 'caller1', { startLine: 0, endLine: 3 });
    const caller2 = addSymbol(db, b, 'caller2', { startLine: 5, endLine: 8 });
    const callee1 = addSymbol(db, b, 'callee1', { startLine: 10, endLine: 12 });
    const callee2 = addSymbol(db, b, 'callee2', { startLine: 14, endLine: 16 });

    addRef(db, b, target, { name: 'Target', kind: 'call', fromSymbolId: caller1, line: 1 });
    addRef(db, b, target, { name: 'Target', kind: 'call', fromSymbolId: caller2, line: 6 });
    addRef(db, a, callee1, { name: 'callee1', kind: 'call', fromSymbolId: target, line: 2 });
    addRef(db, a, callee2, { name: 'callee2', kind: 'call', fromSymbolId: target, line: 3 });

    const all = expectContext(symbolContext(db, target));
    const second = expectContext(symbolContext(db, target, { offset: 1 }));

    expect(second.usages.total).toBe(all.usages.total);
    expect(second.usages.items).toEqual([all.usages.items[1]]);
    expect(second.callers.items).toEqual([all.callers.items[1]]);
    expect(second.callees.items).toEqual([all.callees.items[1]]);
  });

  it('returns the second of three usages with truthful total and omitted counts', () => {
    const a = addFile(db, 'src/a.ts');
    const target = addSymbol(db, a, 'Target');
    addRef(db, a, target, { name: 'Target', kind: 'call', line: 10 });
    addRef(db, a, target, { name: 'Target', kind: 'call', line: 20 });
    addRef(db, a, target, { name: 'Target', kind: 'call', line: 30 });

    const all = expectContext(symbolContext(db, target));
    const page = expectContext(symbolContext(db, target, { usageLimit: 1, offset: 1 }));

    expect(page.usages.total).toBe(3);
    expect(page.usages.items).toEqual([all.usages.items[1]]);
    expect(page.usages.items).toHaveLength(1);
    expect(page.usages.omitted).toBe(2);
  });

  it('falls back to defaults for invalid limits/offset and clamps huge limits', () => {
    const a = addFile(db, 'src/a.ts');
    const target = addSymbol(db, a, 'Target');
    for (let i = 0; i < 210; i++) {
      addRef(db, a, target, { name: 'Target', kind: 'call', line: i + 1 });
    }

    const defaults = expectContext(
      symbolContext(db, target, { usageLimit: Number.NaN, offset: -1 })
    );
    expect(defaults.usages.items).toHaveLength(20);
    expect(defaults.usages.items[0]!.line).toBe(1);

    const clamped = expectContext(symbolContext(db, target, { usageLimit: 1_000_000 }));
    expect(clamped.usages.items).toHaveLength(200);
    expect(clamped.usages.total).toBe(210);
    expect(clamped.usages.omitted).toBe(10);
  });

  it('caps same-name definitions at 200 and reports the true total', () => {
    const targetFile = addFile(db, 'src/defs/a.ts');
    const target = addSymbol(db, targetFile, 'Dup');
    for (let i = 0; i < 249; i++) {
      const suffix = String(i).padStart(3, '0');
      const file = addFile(db, `src/defs/f${suffix}.ts`);
      addSymbol(db, file, 'Dup');
    }

    const context = expectContext(symbolContext(db, target));

    expect(context.definitions).toHaveLength(200);
    expect(context.definitionsTotal).toBe(250);
    // Deterministic order: path then id.
    expect(context.definitions[0]!.path).toBe('src/defs/a.ts');
  });
});

describe('symbolContext kinds and ordering', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeRefDb();
  });

  afterEach(() => {
    db.close();
  });

  it('filters usages by kind, including unresolved rows', () => {
    const a = addFile(db, 'src/a.ts');
    const target = addSymbol(db, a, 'Target');
    addRef(db, a, target, { name: 'Target', kind: 'call', line: 1 });
    addRef(db, a, target, { name: 'Target', kind: 'reference', line: 2 });
    addRef(db, a, target, { name: 'Target', kind: 'type', line: 3 });
    addRef(db, a, null, { name: 'Target', kind: 'call', line: 4 });

    const callsOnly = expectContext(symbolContext(db, target, { kinds: ['call'] }));
    expect(callsOnly.usages.total).toBe(1);
    expect(callsOnly.usages.items[0]!.line).toBe(1);

    const unresolvedCalls = expectContext(
      symbolContext(db, target, { kinds: ['call'], includeUnresolved: true })
    );
    expect(unresolvedCalls.usages.total).toBe(2);
    expect(unresolvedCalls.usages.items.map((u) => u.line)).toEqual([1, 4]);
  });

  it('orders usages by path, line, column and ref id deterministically', () => {
    const a = addFile(db, 'src/a.ts');
    const m = addFile(db, 'src/m.ts');
    const z = addFile(db, 'src/z.ts');
    const target = addSymbol(db, a, 'Target');

    // Insert out of order; the query must not return insertion order.
    addRef(db, z, target, { name: 'Target', kind: 'call', line: 1 });
    addRef(db, a, target, { name: 'Target', kind: 'call', line: 9 });
    addRef(db, m, target, { name: 'Target', kind: 'call', line: 4 });
    addRef(db, a, target, { name: 'Target', kind: 'call', line: 2 });

    const context = expectContext(symbolContext(db, target));

    expect(context.usages.items.map((u) => [u.path, u.line])).toEqual([
      ['src/a.ts', 2],
      ['src/a.ts', 9],
      ['src/m.ts', 4],
      ['src/z.ts', 1],
    ]);
    expect(symbolContext(db, target)).toEqual(context);
  });
});

describe('callers and callees', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeRefDb();
  });

  afterEach(() => {
    db.close();
  });

  it('returns paged caller and callee wrappers with mapped via kinds', () => {
    const a = addFile(db, 'src/a.ts');
    const b = addFile(db, 'src/b.ts');
    const target = addSymbol(db, a, 'Target', { startLine: 0, endLine: 5 });
    const caller1 = addSymbol(db, b, 'caller1', { startLine: 0, endLine: 2 });
    const caller2 = addSymbol(db, b, 'caller2', { startLine: 4, endLine: 6 });
    const callee1 = addSymbol(db, a, 'callee1', { startLine: 10, endLine: 12 });
    const callee2 = addSymbol(db, a, 'callee2', { startLine: 14, endLine: 16 });

    addRef(db, b, target, { name: 'Target', kind: 'call', fromSymbolId: caller1, line: 1 });
    addRef(db, b, target, { name: 'Target', kind: 'new', fromSymbolId: caller2, line: 5 });
    addRef(db, a, callee1, { name: 'callee1', kind: 'call', fromSymbolId: target, line: 11 });
    addRef(db, a, callee2, { name: 'callee2', kind: 'extends', fromSymbolId: target, line: 12 });

    const firstCallers = callers(db, target, { limit: 1 });
    expect(firstCallers.total).toBe(2);
    expect(firstCallers.items).toHaveLength(1);
    expect(firstCallers.omitted).toBe(1);
    expect(firstCallers.items[0]).toMatchObject({
      symbol: { id: caller1 },
      line: 1,
      via: 'call',
    });

    const secondCallers = callers(db, target, { limit: 1, offset: 1 });
    expect(secondCallers.items).toHaveLength(1);
    expect(secondCallers.items[0]).toMatchObject({
      symbol: { id: caller2 },
      line: 5,
      via: 'call',
    });

    const secondCallees = callees(db, target, { limit: 1, offset: 1 });
    expect(secondCallees.total).toBe(2);
    expect(secondCallees.items).toHaveLength(1);
    expect(secondCallees.omitted).toBe(1);
    expect(secondCallees.items[0]).toMatchObject({
      symbol: { id: callee2 },
      line: 12,
      via: 'extends',
    });

    const firstCallees = callees(db, target, { limit: 1 });
    expect(firstCallees.items[0]).toMatchObject({ symbol: { id: callee1 }, via: 'call' });
  });

  it('reports the call-site path and line for callees', () => {
    const a = addFile(db, 'src/a.ts');
    const b = addFile(db, 'src/b.ts');
    const foo = addSymbol(db, a, 'foo', { startLine: 0, endLine: 2 });
    const main = addSymbol(db, b, 'main', { startLine: 5, endLine: 20 });
    // The call is in b.ts:12; the callee is defined in a.ts.
    addRef(db, b, foo, { name: 'foo', kind: 'call', fromSymbolId: main, line: 12 });

    const calleePage = callees(db, main);
    expect(calleePage.items[0]).toMatchObject({
      callSitePath: 'src/b.ts',
      line: 12,
      symbol: { name: 'foo', path: 'src/a.ts' },
    });

    // A caller lives in the same file as its call site.
    const callerPage = callers(db, foo);
    expect(callerPage.items[0]).toMatchObject({
      callSitePath: 'src/b.ts',
      line: 12,
      symbol: { name: 'main', path: 'src/b.ts' },
    });
  });

  it('returns an empty page for a not-found target', () => {
    expect(callers(db, 'missing')).toEqual({ total: 0, items: [], omitted: 0 });
    expect(callees(db, 'missing')).toEqual({ total: 0, items: [], omitted: 0 });
    expect(callers(db, 9999)).toEqual({ total: 0, items: [], omitted: 0 });
    expect(callees(db, 9999)).toEqual({ total: 0, items: [], omitted: 0 });
  });

  it('returns an empty page for an ambiguous target', () => {
    const a = addFile(db, 'src/a.ts');
    const z = addFile(db, 'src/z.ts');
    addSymbol(db, a, 'Dup');
    addSymbol(db, z, 'Dup');

    expect(callers(db, 'Dup')).toEqual({ total: 0, items: [], omitted: 0 });
    expect(callees(db, 'Dup')).toEqual({ total: 0, items: [], omitted: 0 });
  });
});

// ---------------------------------------------------------------------------
// Task 2.3: call-path tracing.
// ---------------------------------------------------------------------------

describe('callPath', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = makeRefDb();
  });

  afterEach(() => {
    db.close();
  });

  function makeChain(names: string[]): number[] {
    const file = addFile(db, 'src/chain.ts');
    return names.map((name) => addSymbol(db, file, name));
  }

  it('returns one 2-node path for a direct edge', () => {
    const [a, b] = makeChain(['a', 'b']);
    addEdge(db, a!, b!, 'calls');

    const paths = callPath(db, a!, b!);

    expect(paths).toHaveLength(1);
    expect(paths[0]!.nodes.map((n) => n.id)).toEqual([a, b]);
    expect(paths[0]!.nodes.map((n) => n.name)).toEqual(['a', 'b']);
  });

  it('dedupes an ordered pair carrying two traversable edge kinds', () => {
    const [a, b] = makeChain(['a', 'b']);
    // `edges` is unique per (from, to, kind), so both rows exist.
    addEdge(db, a!, b!, 'calls');
    addEdge(db, a!, b!, 'extends');

    const paths = callPath(db, a!, b!);

    expect(paths).toHaveLength(1);
    expect(paths[0]!.nodes.map((n) => n.id)).toEqual([a, b]);
  });

  it('finds a 3-hop path across calls/extends/implements edges', () => {
    const [a, b, c, d] = makeChain(['a', 'b', 'c', 'd']);
    addEdge(db, a!, b!, 'calls');
    addEdge(db, b!, c!, 'extends');
    addEdge(db, c!, d!, 'implements');

    const paths = callPath(db, a!, d!);

    expect(paths).toHaveLength(1);
    expect(paths[0]!.nodes.map((n) => n.id)).toEqual([a, b, c, d]);
  });

  it('returns [] when no path exists', () => {
    const [a, b] = makeChain(['a', 'b']);
    addEdge(db, b!, a!, 'calls');

    expect(callPath(db, a!, b!)).toEqual([]);
  });

  it('does not loop forever on a cycle', () => {
    const [a, b, c] = makeChain(['a', 'b', 'c']);
    addEdge(db, a!, b!, 'calls');
    addEdge(db, b!, a!, 'calls');
    addEdge(db, b!, c!, 'calls');

    const paths = callPath(db, a!, c!);

    expect(paths).toHaveLength(1);
    expect(paths[0]!.nodes.map((n) => n.id)).toEqual([a, b, c]);
  });

  it('honours maxDepth and excludes a 3-hop path at maxDepth 2', () => {
    const [a, b, c, d] = makeChain(['a', 'b', 'c', 'd']);
    addEdge(db, a!, b!, 'calls');
    addEdge(db, b!, c!, 'calls');
    addEdge(db, c!, d!, 'calls');

    expect(callPath(db, a!, d!, { maxDepth: 2 })).toEqual([]);
    expect(callPath(db, a!, d!, { maxDepth: 3 })).toHaveLength(1);
  });

  it('honours maxPaths and yields a deterministic first path', () => {
    const [a, b, c, d] = makeChain(['a', 'b', 'c', 'd']);
    // Diamond: a->b->d and a->c->d. b has the lower id and is explored first.
    addEdge(db, a!, b!, 'calls');
    addEdge(db, a!, c!, 'calls');
    addEdge(db, b!, d!, 'calls');
    addEdge(db, c!, d!, 'calls');

    const all = callPath(db, a!, d!);
    expect(all).toHaveLength(2);
    expect(all.map((p) => p.nodes.map((n) => n.id))).toEqual([
      [a, b, d],
      [a, c, d],
    ]);

    const capped = callPath(db, a!, d!, { maxPaths: 1 });
    expect(capped).toHaveLength(1);
    expect(capped[0]!.nodes.map((n) => n.id)).toEqual([a, b, d]);
  });

  it('returns [] for not-found and ambiguous endpoints', () => {
    const [a, b] = makeChain(['a', 'b']);
    addEdge(db, a!, b!, 'calls');
    const z = addFile(db, 'src/z.ts');
    addSymbol(db, z, 'a');

    expect(callPath(db, 'missing', b!)).toEqual([]);
    expect(callPath(db, a!, 'missing')).toEqual([]);
    expect(callPath(db, 'a', b!)).toEqual([]);
  });
});
