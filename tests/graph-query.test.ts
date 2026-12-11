import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { makeRefDb, addFile, addSymbol } from './helpers/ref-db.js';
import { findSymbols } from '../src/graph/query.js';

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
