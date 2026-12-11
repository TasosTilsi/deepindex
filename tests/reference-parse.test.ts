import { describe, it, expect } from 'vitest';
import { parseFile } from '../src/graph/parse.js';
import { LANGUAGE_CONFIGS } from '../src/parser/languages.js';

describe('declaration name spans', () => {
  it('records the declaration-name span', async () => {
    const { symbols } = await parseFile('a.ts', 'export function helper(a: number) { return a; }', '.ts');
    const s = symbols.find((x) => x.name === 'helper')!;
    expect(s.nameLine).toBe(1);
    expect(s.nameStartCol).toBe(16);
    expect(s.nameEndCol).toBe(22);
  });

  it('records a Python function name span', async () => {
    const { symbols } = await parseFile('a.py', 'def helper(a):\n    return a\n', '.py');
    const s = symbols.find((x) => x.name === 'helper')!;
    expect(s.nameLine).toBe(1);
    expect(s.nameStartCol).toBe(4);
    expect(s.nameEndCol).toBe(10);
  });

  it('records a Go function name span', async () => {
    const { symbols } = await parseFile('a.go', 'package main\n\nfunc Helper() {}\n', '.go');
    const s = symbols.find((x) => x.name === 'Helper')!;
    expect(s.nameLine).toBe(3);
    expect(s.nameStartCol).toBe(5);
    expect(s.nameEndCol).toBe(11);
  });

  it('records a C declarator name span', async () => {
    const { symbols } = await parseFile('a.c', 'int helper(int a) { return a; }\n', '.c');
    const s = symbols.find((x) => x.name === 'helper')!;
    expect(s.nameLine).toBe(1);
    expect(s.nameStartCol).toBe(4);
    expect(s.nameEndCol).toBe(10);
  });

  it('records a C++ declarator name span', async () => {
    const { symbols } = await parseFile('a.cpp', 'int helper(int a) { return a; }\n', '.cpp');
    const s = symbols.find((x) => x.name === 'helper')!;
    expect(s.nameLine).toBe(1);
    expect(s.nameStartCol).toBe(4);
    expect(s.nameEndCol).toBe(10);
  });
});

describe('method symbols', () => {
  it('captures a TS class method and marks it exported when the class is exported', async () => {
    const src = 'export class Service {\n  run() { return 1; }\n}\n';
    const { symbols } = await parseFile('a.ts', src, '.ts');
    const cls = symbols.find((s) => s.name === 'Service')!;
    const method = symbols.find((s) => s.name === 'run')!;
    expect(cls.exported).toBe(true);
    expect(method).toBeDefined();
    expect(method.kind).toBe('method');
    expect(method.exported).toBe(true);
    expect(method.nameLine).toBe(2);
    expect(method.nameStartCol).toBe(2);
    expect(method.nameEndCol).toBe(5);
  });

  it('captures constructors as methods', async () => {
    const src = 'export class Box {\n  constructor() {}\n}\n';
    const { symbols } = await parseFile('a.ts', src, '.ts');
    const ctor = symbols.find((s) => s.name === 'constructor')!;
    expect(ctor).toBeDefined();
    expect(ctor.kind).toBe('method');
    expect(ctor.exported).toBe(true);
  });

  it('captures methods of an anonymous exported default class', async () => {
    const { symbols } = await parseFile('a.ts', 'export default class {\n  run() {}\n}\n', '.ts');
    const method = symbols.find((s) => s.name === 'run')!;
    expect(method).toBeDefined();
    expect(method.exported).toBe(true);
  });

  it('captures an exported abstract class and its exported methods', async () => {
    const src = 'export abstract class Base {\n  run() { return 1; }\n}\n';
    const { symbols } = await parseFile('a.ts', src, '.ts');
    const cls = symbols.find((s) => s.name === 'Base')!;
    const method = symbols.find((s) => s.name === 'run')!;
    expect(cls).toBeDefined();
    expect(cls.kind).toBe('class');
    expect(cls.exported).toBe(true);
    expect(method).toBeDefined();
    expect(method.exported).toBe(true);
  });

  it('does not mark a method of a non-exported abstract class exported', async () => {
    const src = 'abstract class Base {\n  run() { return 1; }\n}\n';
    const { symbols } = await parseFile('a.ts', src, '.ts');
    const cls = symbols.find((s) => s.name === 'Base')!;
    const method = symbols.find((s) => s.name === 'run')!;
    expect(cls).toBeDefined();
    expect(method).toBeDefined();
    expect(method.exported).toBe(false);
  });

  it('does not emit object-literal methods as phantom symbols', async () => {
    const src = 'const o = { helper() { return 1; } };\nfoo({ m() {} });\n';
    const { symbols } = await parseFile('a.ts', src, '.ts');
    expect(symbols.some((s) => s.name === 'helper')).toBe(false);
    expect(symbols.some((s) => s.name === 'm')).toBe(false);
  });

  it('does not mark a method of a non-exported TS class exported', async () => {
    const src = 'class Hidden {\n  run() { return 1; }\n}\n';
    const { symbols } = await parseFile('a.ts', src, '.ts');
    const method = symbols.find((s) => s.name === 'run')!;
    expect(method).toBeDefined();
    expect(method.exported).toBe(false);
  });

  it('captures a Go method and applies the capitalisation rule', async () => {
    const src = 'package main\n\ntype T struct{}\n\nfunc (t T) Do() {}\nfunc (t T) hidden() {}\n';
    const { symbols } = await parseFile('a.go', src, '.go');
    const exported = symbols.find((s) => s.name === 'Do')!;
    const hidden = symbols.find((s) => s.name === 'hidden')!;
    expect(exported).toBeDefined();
    expect(exported.kind).toBe('method');
    expect(exported.exported).toBe(true);
    expect(hidden).toBeDefined();
    expect(hidden.kind).toBe('method');
    expect(hidden.exported).toBe(false);
  });
});

describe('language reference config', () => {
  it('lists atomic reference node types, never composite wrappers', () => {
    const wrappers = new Set(['generic_name', 'qualified_name']);
    for (const [lang, cfg] of Object.entries(LANGUAGE_CONFIGS)) {
      for (const nodeType of cfg.referenceNodes ?? []) {
        expect(wrappers.has(nodeType), `${lang} referenceNodes must not contain ${nodeType}`).toBe(
          false
        );
      }
    }
  });

  it('seeds Go selector fields as references', () => {
    expect(LANGUAGE_CONFIGS.go.referenceNodes).toContain('field_identifier');
  });
});
