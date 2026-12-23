import { describe, it, expect } from 'vitest';
import { parseFile } from '../src/graph/parse.js';
import { LANGUAGE_CONFIGS } from '../src/parser/languages.js';

describe('declaration name spans', () => {
  it('gives a nested const its own span and keeps it unexported (C4)', async () => {
    const { symbols } = await parseFile(
      'a.ts',
      [
        'export const outer = (() => {',
        '  const inner = 1;',
        '  return inner;',
        '})();',
      ].join('\n'),
      '.ts'
    );
    const outer = symbols.find((symbol) => symbol.name === 'outer')!;
    const inner = symbols.find((symbol) => symbol.name === 'inner')!;
    expect(outer.exported).toBe(true);
    expect(outer.startLine).toBe(0);
    expect(outer.endLine).toBe(3);
    expect(inner.exported).toBe(false);
    expect(inner.startLine).toBe(1);
    expect(inner.endLine).toBe(1);
    expect(inner.startCol).toBeGreaterThan(0);
  });

  it('gives each declarator in a multi-declarator statement its own span', async () => {
    const { symbols } = await parseFile(
      'a.ts',
      'const a = 1, b = () => { const c = 2; return c; };',
      '.ts'
    );
    const a = symbols.find((symbol) => symbol.name === 'a')!;
    const b = symbols.find((symbol) => symbol.name === 'b')!;
    const c = symbols.find((symbol) => symbol.name === 'c')!;
    expect(a.startCol).toBeLessThan(b.startCol);
    expect(b.startCol).toBeLessThan(c.startCol);
    expect(c.exported).toBe(false);
  });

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

  it('records the full declaration span across lines', async () => {
    const src = 'export function helper(\n  a: number,\n) {\n  return a;\n}\n';
    const { symbols } = await parseFile('a.ts', src, '.ts');
    const s = symbols.find((x) => x.name === 'helper')!;
    // The declaration node is the `function` child of the export statement.
    expect(s.startLine).toBe(0);
    expect(s.startCol).toBe(7);
    expect(s.endLine).toBe(4);
    expect(s.endCol).toBe(1);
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

  it('distinguishes a Go free function from a receiver method', async () => {
    const src = 'package main\n\ntype T struct{}\n\nfunc free() {}\nfunc (t T) Meth() {}\n';
    const { symbols } = await parseFile('a.go', src, '.go');
    expect(symbols.find((s) => s.name === 'free')!.kind).toBe('function');
    expect(symbols.find((s) => s.name === 'Meth')!.kind).toBe('method');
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

describe('Go type declarations', () => {
  it('emits a type symbol named by the type_spec and type_alias', async () => {
    const src = 'package main\n\ntype Service struct{}\n\ntype Alias = Service\n';
    const { symbols } = await parseFile('a.go', src, '.go');

    const services = symbols.filter((s) => s.name === 'Service');
    expect(services).toHaveLength(1);
    expect(services[0]).toMatchObject({ kind: 'type', exported: true, nameLine: 3 });

    const alias = symbols.find((s) => s.name === 'Alias');
    expect(alias).toMatchObject({ kind: 'type', exported: true });
    // No symbol is ever produced from the `type_declaration` wrapper itself.
    expect(symbols.every((s) => s.name.length > 0)).toBe(true);
  });

  it('keeps the aliased type as a type reference and the spec name out of the refs', async () => {
    const src = 'package main\n\ntype Alias = Service\n';
    const { references } = await parseFile('a.go', src, '.go');
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'Service', kind: 'type', startLine: 3 })
    );
    expect(references.some((r) => r.name === 'Alias')).toBe(false);
  });
});

describe('Elixir definitions', () => {
  const src = [
    'defmodule Demo do',
    '  def run do',
    '    1',
    '  end',
    '  defp hidden do',
    '    2',
    '  end',
    '  defmacro mac(x), do: x',
    'end',
    '',
  ].join('\n');

  it('emits symbols for defmodule, def, defp and defmacro calls', async () => {
    const { symbols } = await parseFile('a.ex', src, '.ex');

    expect(symbols).toContainEqual(
      expect.objectContaining({ name: 'Demo', kind: 'class', exported: true, nameLine: 1 })
    );
    expect(symbols).toContainEqual(
      expect.objectContaining({ name: 'run', kind: 'method', exported: true, nameLine: 2 })
    );
    expect(symbols).toContainEqual(
      expect.objectContaining({ name: 'hidden', kind: 'method', exported: false, nameLine: 5 })
    );
    expect(symbols).toContainEqual(
      expect.objectContaining({ name: 'mac', kind: 'method', nameLine: 8 })
    );
  });

  it('does not emit the definition keywords as references', async () => {
    const { references } = await parseFile('a.ex', src, '.ex');
    for (const keyword of ['defmodule', 'def', 'defp', 'defmacro']) {
      expect(
        references.some((r) => r.name === keyword),
        `${keyword} must not be a reference`
      ).toBe(false);
    }
  });
});

describe('Rust impl containers', () => {
  it('names the internal impl container after the implemented type', async () => {
    const src = 'struct Service;\nimpl Service {\n  fn run(&self) {}\n}\n';
    const { symbols } = await parseFile('a.rs', src, '.rs');

    const types = symbols.filter((s) => s.name === 'Service' && s.kind === 'class');
    const impls = symbols.filter((s) => s.kind === 'impl');
    expect(types).toHaveLength(1);
    expect(impls).toHaveLength(1);
    expect(impls[0]!.name).toBe('Service');
    // The struct remains the user-facing definition; the impl is an extra internal row.
    expect(symbols.filter((s) => s.name === 'Service')).toHaveLength(2);
  });

  it('names a trait impl after the implemented type, not the trait', async () => {
    const { symbols } = await parseFile(
      'a.rs',
      'impl Display for Service { fn fmt(&self) {} }\n',
      '.rs'
    );
    expect(symbols.find((s) => s.kind === 'impl')?.name).toBe('Service');
  });

  it('names a generic impl container after the base type', async () => {
    const { symbols } = await parseFile('a.rs', 'impl<T> Service<T> { fn run(&self) {} }\n', '.rs');
    expect(symbols.find((s) => s.kind === 'impl')?.name).toBe('Service');
  });

  it('names a scoped impl container after the final path segment', async () => {
    for (const src of [
      'impl crate::Service { fn run(&self) {} }\n',
      'impl crate::models::Service { fn run(&self) {} }\n',
      'impl<T> crate::models::Service<T> { fn run(&self) {} }\n',
    ]) {
      const { symbols } = await parseFile('a.rs', src, '.rs');
      expect(symbols.find((s) => s.kind === 'impl')?.name, src).toBe('Service');
    }
  });

  it('keeps an impl-header implemented type as a reference', async () => {
    const plain = await parseFile('a.rs', 'struct Service;\nimpl Service { fn run(&self) {} }\n', '.rs');
    expect(plain.references).toContainEqual(
      expect.objectContaining({ name: 'Service', kind: 'type', startLine: 2 })
    );

    // Trait impl: the trait and the implemented type are both references, while the
    // hidden container's own name span is not suppressed.
    const trait = await parseFile('a.rs', 'impl Display for Service { fn fmt(&self) {} }\n', '.rs');
    expect(trait.references).toContainEqual(
      expect.objectContaining({ name: 'Display', kind: 'type' })
    );
    expect(trait.references).toContainEqual(
      expect.objectContaining({ name: 'Service', kind: 'type' })
    );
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

describe('reference extraction', () => {
  it('distinguishes a call from a plain reference and excludes declarations', async () => {
    const src = `export function helper() {}\nexport function caller() { helper(); }\nconst x = helper;\n`;
    const { references } = await parseFile('a.ts', src, '.ts');
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'helper', kind: 'call', startLine: 2 })
    );
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'helper', kind: 'reference', startLine: 3 })
    );
    expect(references.filter((r) => r.name === 'helper' && r.startLine === 1)).toHaveLength(0);
  });

  it('records 1-based lines and columns for each occurrence', async () => {
    const { references } = await parseFile('a.ts', 'const x = helper;\n', '.ts');
    const ref = references.find((r) => r.name === 'helper')!;
    expect(ref.startLine).toBe(1);
    expect(ref.startCol).toBe(10);
    expect(ref.endLine).toBe(1);
    expect(ref.endCol).toBe(16);
  });

  it('excludes imported names', async () => {
    const src = `import { helper } from './x.js';\nhelper();\n`;
    const { references } = await parseFile('a.ts', src, '.ts');
    expect(references.filter((r) => r.name === 'helper' && r.startLine === 1)).toHaveLength(0);
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'helper', kind: 'call', startLine: 2 })
    );
  });

  it('extracts the receiver of a member call', async () => {
    const { references } = await parseFile('a.ts', 'obj.helper();\n', '.ts');
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'helper', kind: 'call', receiver: 'obj' })
    );
  });

  it('extracts the receiver of an optional-chain call', async () => {
    const { references } = await parseFile('a.ts', 'foo?.bar();\n', '.ts');
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'bar', kind: 'call', receiver: 'foo' })
    );
  });

  it('resolves receiverType from a parameter annotation and keeps the receiver a reference', async () => {
    const src = `function f(s: Service) { s.run(); }\n`;
    const { references } = await parseFile('a.ts', src, '.ts');
    expect(references).toContainEqual(
      expect.objectContaining({
        name: 'run',
        kind: 'call',
        receiver: 's',
        receiverType: 'Service',
      })
    );
    // Only the final identifier of the callee is the call; `s` is a receiver reference.
    const receiverRefs = references.filter((r) => r.name === 's');
    expect(receiverRefs).toHaveLength(1);
    expect(receiverRefs[0]!.kind).toBe('reference');
    expect(references.filter((r) => r.name === 's' && r.kind === 'call')).toHaveLength(0);
  });

  it('extracts a Python call', async () => {
    const src = `def helper():\n    pass\n\ndef caller():\n    helper()\n`;
    const { references } = await parseFile('a.py', src, '.py');
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'helper', kind: 'call', startLine: 5 })
    );
    expect(references.filter((r) => r.name === 'helper' && r.startLine === 1)).toHaveLength(0);
  });

  it('extracts a Python receiverType from an annotated parameter', async () => {
    const src = `def g(s: Service):\n    s.run()\n`;
    const { references } = await parseFile('a.py', src, '.py');
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'run', receiver: 's', receiverType: 'Service' })
    );
  });

  it('classifies a Java construction as new', async () => {
    const src = `class A { void f() { Service x = new Service(); } }\n`;
    const { references } = await parseFile('a.java', src, '.java');
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'Service', kind: 'new', startLine: 1 })
    );
  });

  it('extracts a Go method call receiver and receiverType', async () => {
    const src = `package main\n\ntype T struct{}\n\nfunc (t T) Do() {}\n\nfunc f(t T) {\n\tt.Do()\n}\n`;
    const { references } = await parseFile('a.go', src, '.go');
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'Do', kind: 'call', receiver: 't', receiverType: 'T' })
    );
  });

  it('keeps calls when a name filter hides non-call references', async () => {
    const src = `helper();\nconst y = helper;\n`;
    const { references } = await parseFile('a.ts', src, '.ts', {
      nameFilter: new Set(['nope']),
    });
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'helper', kind: 'call', startLine: 1 })
    );
    expect(references.filter((r) => r.name === 'helper' && r.kind === 'reference')).toHaveLength(0);
  });

  it('stops at maxReferences and flags truncation', async () => {
    const { references, referencesTruncated } = await parseFile('a.ts', 'a(); b(); c();\n', '.ts', {
      maxReferences: 2,
    });
    expect(references).toHaveLength(2);
    expect(referencesTruncated).toBe(true);
  });

  it('does not flag truncation when the cap is exactly met', async () => {
    const { references, referencesTruncated } = await parseFile('a.ts', 'a(); b();\n', '.ts', {
      maxReferences: 2,
    });
    expect(references).toHaveLength(2);
    expect(referencesTruncated).toBe(false);
  });

  it('rethrows a missing grammar when strict', async () => {
    const cfg = LANGUAGE_CONFIGS.zig;
    const original = cfg.wasmFile;
    cfg.wasmFile = 'definitely-missing.wasm';
    try {
      await expect(
        parseFile('a.zig', 'fn f() void {}\n', '.zig', { strict: true })
      ).rejects.toThrow(/Grammar not available/);
    } finally {
      cfg.wasmFile = original;
    }
  });

  it('treats a TS shorthand property value as a usage', async () => {
    const src = `export function helper() {}\nconst o = { helper };\n`;
    const { references } = await parseFile('a.ts', src, '.ts');
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'helper', kind: 'reference', startLine: 2 })
    );
  });

  it('extracts the final identifier of a Rust scoped call', async () => {
    const src = `fn f() {\n    foo::bar();\n}\n`;
    const { references } = await parseFile('a.rs', src, '.rs');
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'bar', kind: 'call', startLine: 2 })
    );
    // The namespace segment is a reference, never a call edge.
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'foo', kind: 'reference', startLine: 2 })
    );
    expect(references.filter((r) => r.name === 'foo' && r.kind === 'call')).toHaveLength(0);
  });

  it('classifies a JSX element name as jsx', async () => {
    const { references } = await parseFile('a.jsx', 'const x = <Service />;\n', '.jsx');
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'Service', kind: 'jsx', startLine: 1 })
    );
  });

  it('records the qualifier of a namespaced construction as the receiver', async () => {
    const { references } = await parseFile('a.ts', 'const x = new lib.Widget();\n', '.ts');
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'Widget', kind: 'new', receiver: 'lib' })
    );
    // The qualifier itself stays a plain reference, never a construction.
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'lib', kind: 'reference' })
    );
  });

  it('records the qualifier of a namespaced JSX member as the receiver', async () => {
    const { references } = await parseFile('a.jsx', 'const x = <lib.Widget />;\n', '.jsx');
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'Widget', kind: 'jsx', receiver: 'lib' })
    );
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'lib', kind: 'reference' })
    );
  });

  it('keeps JSX attribute expressions and skips the attribute name', async () => {
    const { references } = await parseFile(
      'a.jsx',
      'const x = <Service prop={helper} />;\n',
      '.jsx'
    );
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'helper', kind: 'reference' })
    );
    expect(references.some((r) => r.name === 'prop')).toBe(false);
  });

  it('does not emit object-literal keys or method names as references', async () => {
    const { references } = await parseFile('a.ts', 'const o = { helper: 1, run() {} };\n', '.ts');
    expect(references.some((r) => r.name === 'helper')).toBe(false);
    expect(references.some((r) => r.name === 'run')).toBe(false);
  });

  it('classifies TS extends and implements clauses', async () => {
    const src = `class A extends Base implements I {}\n`;
    const { references } = await parseFile('a.ts', src, '.ts');
    expect(references).toContainEqual(expect.objectContaining({ name: 'Base', kind: 'extends' }));
    expect(references).toContainEqual(expect.objectContaining({ name: 'I', kind: 'implements' }));
  });

  it('documents PHP per-segment name references', async () => {
    const src = `<?php\nA\\B\\foo();\n`;
    const { references } = await parseFile('a.php', src, '.php');
    // The grammar keeps each path segment as its own `name`; only the final one is a call.
    for (const segment of ['A', 'B'] as const) {
      expect(references).toContainEqual(
        expect.objectContaining({ name: segment, kind: 'reference', startLine: 2 })
      );
      expect(references.filter((r) => r.name === segment && r.kind === 'call')).toHaveLength(0);
    }
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'foo', kind: 'call', startLine: 2 })
    );
    expect(references.some((r) => r.name === 'A\\B\\foo')).toBe(false);
  });

  it('keeps a simple call as call (final identifier rule)', async () => {
    const { references } = await parseFile('a.ts', 'helper();\n', '.ts');
    expect(references).toEqual([expect.objectContaining({ name: 'helper', kind: 'call' })]);
  });

  it('emits no call for a subscript callee (TS)', async () => {
    const { references } = await parseFile('a.ts', 'obj[key]();\n', '.ts');
    expect(references.some((r) => r.kind === 'call')).toBe(false);
    expect(references).toContainEqual(expect.objectContaining({ name: 'obj', kind: 'reference' }));
    expect(references).toContainEqual(expect.objectContaining({ name: 'key', kind: 'reference' }));
  });

  it('emits no call for a subscript callee (Python)', async () => {
    const { references } = await parseFile('a.py', 'handlers[name]()\n', '.py');
    expect(references.some((r) => r.kind === 'call')).toBe(false);
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'handlers', kind: 'reference' })
    );
    expect(references).toContainEqual(expect.objectContaining({ name: 'name', kind: 'reference' }));
  });

  it('emits no call for an index callee (Go)', async () => {
    const { references } = await parseFile('a.go', 'package main\nfunc f() { fns[i]() }\n', '.go');
    expect(references.some((r) => r.kind === 'call')).toBe(false);
    expect(references).toContainEqual(expect.objectContaining({ name: 'fns', kind: 'reference' }));
    expect(references).toContainEqual(expect.objectContaining({ name: 'i', kind: 'reference' }));
  });

  it('excludes Python parameter declarations', async () => {
    const src = `def f(handlers, name, x=1, y: int = 2):\n    pass\n`;
    const { references } = await parseFile('a.py', src, '.py');
    for (const name of ['handlers', 'name', 'x', 'y']) {
      expect(references.some((r) => r.name === name), `${name} must not be a reference`).toBe(false);
    }
  });

  it('excludes JS/TS destructuring bindings', async () => {
    const src = `const { a: b } = obj;\nconst [first, second] = arr;\n`;
    const { references } = await parseFile('a.ts', src, '.ts');
    for (const name of ['a', 'b', 'first', 'second']) {
      expect(references.some((r) => r.name === name), `${name} must not be a reference`).toBe(false);
    }
    expect(references).toContainEqual(expect.objectContaining({ name: 'obj' }));
    expect(references).toContainEqual(expect.objectContaining({ name: 'arr' }));
  });

  it('excludes interface, abstract method, and enum member declarations', async () => {
    const src = `interface I { foo(): void; }\nabstract class A { abstract m(): void; }\nenum E { A, B }\n`;
    const { references } = await parseFile('a.ts', src, '.ts');
    for (const name of ['foo', 'm', 'A', 'B']) {
      expect(references.some((r) => r.name === name), `${name} must not be a reference`).toBe(false);
    }
  });

  it('excludes a type-parameter declaration but keeps its uses', async () => {
    const src = `function f<T>(x: T) { return x as T; }\n`;
    const { references } = await parseFile('a.ts', src, '.ts');
    expect(references.some((r) => r.name === 'T' && r.startCol === 11)).toBe(false);
    expect(references.some((r) => r.name === 'T' && r.startCol !== 11)).toBe(true);
    expect(references.some((r) => r.name === 'x' && r.startCol === 14)).toBe(false);
  });

  it('resolves receiverType from a preceding TS local annotation', async () => {
    const src = `function f() { const x: Service = new Service(); x.run(); }\n`;
    const { references } = await parseFile('a.ts', src, '.ts');
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'run', receiver: 'x', receiverType: 'Service' })
    );
  });

  it('resolves receiverType from a preceding Python annotated local', async () => {
    const src = `def f():\n    s: Service = get()\n    s.run()\n`;
    const { references } = await parseFile('a.py', src, '.py');
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'run', receiver: 's', receiverType: 'Service' })
    );
  });

  it('resolves receiverType from a preceding Java local', async () => {
    const src = `class A { void f() { Service x = new Service(); x.run(); } }\n`;
    const { references } = await parseFile('a.java', src, '.java');
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'run', receiver: 'x', receiverType: 'Service' })
    );
  });

  it('resolves receiverType from a preceding Go var local', async () => {
    const src = `package main\nfunc f() {\n\tvar x Service\n\tx.Run()\n}\n`;
    const { references } = await parseFile('a.go', src, '.go');
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'Run', receiver: 'x', receiverType: 'Service' })
    );
  });

  it('classifies only direct heritage names as extends/implements', async () => {
    const src = `class A extends Base<T> implements I<J> {}\n`;
    const { references } = await parseFile('a.ts', src, '.ts');
    expect(references).toContainEqual(expect.objectContaining({ name: 'Base', kind: 'extends' }));
    expect(references).toContainEqual(expect.objectContaining({ name: 'I', kind: 'implements' }));
    expect(references).toContainEqual(expect.objectContaining({ name: 'T', kind: 'type' }));
    expect(references).toContainEqual(expect.objectContaining({ name: 'J', kind: 'type' }));
    expect(references.some((r) => r.name === 'T' && r.kind === 'extends')).toBe(false);
    expect(references.some((r) => r.name === 'J' && r.kind === 'implements')).toBe(false);
  });
});

describe('destructuring defaults and computed keys', () => {
  it('emits a reference for a call in a destructuring default', async () => {
    const { references } = await parseFile('a.ts', 'const { x = helper() } = obj;\n', '.ts');
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'helper', kind: 'call', startLine: 1 })
    );
    expect(references.some((r) => r.name === 'x')).toBe(false);
    expect(references).toContainEqual(expect.objectContaining({ name: 'obj', kind: 'reference' }));
  });

  it('emits a reference for a computed destructuring key', async () => {
    const { references } = await parseFile('a.ts', 'const { [key]: v } = obj;\n', '.ts');
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'key', kind: 'reference', startLine: 1 })
    );
    expect(references.some((r) => r.name === 'v')).toBe(false);
  });

  it('keeps a non-computed pattern key out of refs', async () => {
    const { references } = await parseFile('a.ts', 'const { a: target } = obj;\n', '.ts');
    expect(references.some((r) => r.name === 'a')).toBe(false);
    expect(references.some((r) => r.name === 'target')).toBe(false);
  });

  it('descends into defaults and computed keys in parameters and nested patterns', async () => {
    const src = 'function f({ a: y = helper(), [key]: { b = other() } }) {}\n';
    const { references } = await parseFile('a.ts', src, '.ts');
    expect(references).toContainEqual(expect.objectContaining({ name: 'helper', kind: 'call' }));
    expect(references).toContainEqual(expect.objectContaining({ name: 'other', kind: 'call' }));
    expect(references).toContainEqual(expect.objectContaining({ name: 'key', kind: 'reference' }));
    for (const binding of ['y', 'b']) {
      expect(references.some((r) => r.name === binding), `${binding} is a binding`).toBe(false);
    }
  });

  it('keeps defaults inside a for-of destructuring target', async () => {
    const src = 'for (const { x = helper() } of items) {\n  use(x);\n}\n';
    const { references } = await parseFile('a.ts', src, '.ts');
    expect(references).toContainEqual(expect.objectContaining({ name: 'helper', kind: 'call' }));
    expect(references).toContainEqual(expect.objectContaining({ name: 'items', startLine: 1 }));
    expect(references.some((r) => r.name === 'x' && r.startLine === 1)).toBe(false);
    expect(references).toContainEqual(expect.objectContaining({ name: 'x', startLine: 2 }));
  });
});

describe('binding positions', () => {
  it('excludes a for-of loop binding but keeps its uses', async () => {
    const src = 'for (const item of items) {\n  use(item);\n}\n';
    const { references } = await parseFile('a.ts', src, '.ts');
    expect(references.some((r) => r.name === 'item' && r.startLine === 1)).toBe(false);
    expect(references).toContainEqual(expect.objectContaining({ name: 'item', startLine: 2 }));
  });

  it('excludes a for-in loop binding', async () => {
    const { references } = await parseFile('a.ts', 'for (const key in obj) {}\n', '.ts');
    expect(references.some((r) => r.name === 'key')).toBe(false);
    expect(references).toContainEqual(expect.objectContaining({ name: 'obj' }));
  });

  it('excludes a catch parameter but keeps its uses', async () => {
    const src = 'try {\n  run();\n} catch (error) {\n  log(error);\n}\n';
    const { references } = await parseFile('a.ts', src, '.ts');
    expect(references.some((r) => r.name === 'error' && r.startLine === 3)).toBe(false);
    expect(references).toContainEqual(expect.objectContaining({ name: 'error', startLine: 4 }));
  });

  it('descends into a destructured catch parameter', async () => {
    const src = 'try {} catch ({ [key]: message = helper() }) {}\n';
    const { references } = await parseFile('a.ts', src, '.ts');
    expect(references).toContainEqual(expect.objectContaining({ name: 'key', kind: 'reference' }));
    expect(references).toContainEqual(expect.objectContaining({ name: 'helper', kind: 'call' }));
    expect(references.some((r) => r.name === 'message')).toBe(false);
  });

  it('keeps a member-expression for-of target as references', async () => {
    const { references } = await parseFile('a.ts', 'for (obj.prop of items) {}\n', '.ts');
    expect(references).toContainEqual(expect.objectContaining({ name: 'obj' }));
    expect(references).toContainEqual(expect.objectContaining({ name: 'prop' }));
  });

  it('keeps a Python attribute for target as references', async () => {
    const src = 'for obj.attr in items:\n    pass\n';
    const { references } = await parseFile('a.py', src, '.py');
    expect(references).toContainEqual(expect.objectContaining({ name: 'obj' }));
    expect(references).toContainEqual(expect.objectContaining({ name: 'attr' }));
  });

  it('keeps excluding a declaration inside a loop body', async () => {
    const src = 'for (const x of items) {\n  const y = helper();\n  use(y);\n}\n';
    const { references } = await parseFile('a.ts', src, '.ts');
    expect(references.some((r) => r.name === 'y' && r.startLine === 2)).toBe(false);
    expect(references).toContainEqual(expect.objectContaining({ name: 'y', startLine: 3 }));
  });

  it('excludes Python for targets', async () => {
    const src = 'for item in items:\n    use(item)\n';
    const { references } = await parseFile('a.py', src, '.py');
    expect(references.some((r) => r.name === 'item' && r.startLine === 1)).toBe(false);
    expect(references).toContainEqual(expect.objectContaining({ name: 'item', startLine: 2 }));
    expect(references).toContainEqual(expect.objectContaining({ name: 'items', startLine: 1 }));
  });

  it('excludes Python tuple for targets', async () => {
    const src = 'for a, b in pairs:\n    use(a)\n';
    const { references } = await parseFile('a.py', src, '.py');
    expect(references.some((r) => r.name === 'a' && r.startLine === 1)).toBe(false);
    expect(references.some((r) => r.name === 'b')).toBe(false);
    expect(references).toContainEqual(expect.objectContaining({ name: 'a', startLine: 2 }));
  });

  it('excludes Python list for targets', async () => {
    const src = 'for [a, b] in pairs:\n    use(a)\n';
    const { references } = await parseFile('a.py', src, '.py');
    expect(references.some((r) => r.name === 'a' && r.startLine === 1)).toBe(false);
    expect(references.some((r) => r.name === 'b')).toBe(false);
    expect(references).toContainEqual(expect.objectContaining({ name: 'a', startLine: 2 }));
  });

  it('keeps Python attribute and subscript targets as references', async () => {
    const src = 'for obj.attr, data[i] in pairs:\n    use(obj)\n';
    const { references } = await parseFile('a.py', src, '.py');
    for (const name of ['obj', 'attr', 'data', 'i', 'pairs']) {
      expect(
        references.some((r) => r.name === name && r.startLine === 1),
        `${name} is a reference`
      ).toBe(true);
    }
  });

  it('excludes Python comprehension targets but keeps the body usage', async () => {
    const src = 'def f(items):\n    return [x + 1 for x in items]\n';
    const line = src.split('\n')[1]!;
    const bodyCol = line.indexOf('x');
    const targetCol = line.lastIndexOf('for x') + 'for '.length;
    const { references } = await parseFile('a.py', src, '.py');
    expect(references.some((r) => r.name === 'x' && r.startLine === 2 && r.startCol === targetCol)).toBe(
      false
    );
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'x', startLine: 2, startCol: bodyCol })
    );
  });

  it('excludes Python with-as targets but keeps uses', async () => {
    const src = 'with open(path) as handle:\n    use(handle)\n';
    const { references } = await parseFile('a.py', src, '.py');
    expect(references.some((r) => r.name === 'handle' && r.startLine === 1)).toBe(false);
    expect(references).toContainEqual(expect.objectContaining({ name: 'handle', startLine: 2 }));
  });

  it('excludes Python with-as tuple targets', async () => {
    const src = 'with open(path) as (a, b):\n    use(a)\n';
    const { references } = await parseFile('a.py', src, '.py');
    expect(references.some((r) => r.name === 'a' && r.startLine === 1)).toBe(false);
    expect(references.some((r) => r.name === 'b')).toBe(false);
    expect(references).toContainEqual(expect.objectContaining({ name: 'a', startLine: 2 }));
  });

  it('keeps a Python attribute with-as target as references', async () => {
    const src = 'with open(path) as obj.attr:\n    pass\n';
    const { references } = await parseFile('a.py', src, '.py');
    for (const name of ['obj', 'attr', 'path']) {
      expect(references.some((r) => r.name === name), `${name} is a reference`).toBe(true);
    }
  });

  it('excludes Python lambda targets but keeps the body and defaults', async () => {
    const src = 'f = lambda x: x + 1\n';
    const paramCol = src.indexOf('lambda x') + 'lambda '.length;
    const { references } = await parseFile('a.py', src, '.py');
    expect(references.some((r) => r.name === 'x' && r.startCol === paramCol)).toBe(false);
    expect(references.some((r) => r.name === 'x' && r.startCol !== paramCol)).toBe(true);

    const withDefault = await parseFile('b.py', 'f = lambda x=helper(): x\n', '.py');
    expect(withDefault.references).toContainEqual(
      expect.objectContaining({ name: 'helper', kind: 'call' })
    );
  });

  it('excludes Go struct field names but keeps embedded type references', async () => {
    const src = 'package main\n\ntype S struct {\n  Name string\n  Embedded\n}\n';
    const { references } = await parseFile('a.go', src, '.go');
    expect(references.some((r) => r.name === 'Name')).toBe(false);
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'Embedded', kind: 'type', startLine: 5 })
    );
  });

  it('excludes every name of a grouped Go field declaration', async () => {
    const src = 'package main\n\ntype S struct {\n  A, B, C string\n}\n';
    const { references } = await parseFile('a.go', src, '.go');
    for (const name of ['A', 'B', 'C']) {
      expect(references.some((r) => r.name === name), `${name} is a field name`).toBe(false);
    }
    expect(references).toContainEqual(
      expect.objectContaining({ name: 'string', kind: 'type', startLine: 4 })
    );
  });

  it('excludes Go interface method names', async () => {
    const src = 'package main\n\ntype I interface {\n  Do(x int) error\n}\n';
    const { references } = await parseFile('a.go', src, '.go');
    expect(references.some((r) => r.name === 'Do')).toBe(false);
    expect(references).toContainEqual(expect.objectContaining({ name: 'int', kind: 'type' }));
    expect(references).toContainEqual(expect.objectContaining({ name: 'error', kind: 'type' }));
  });

  it('excludes Rust field and variant names but keeps field accesses', async () => {
    const decls = await parseFile('a.rs', 'struct S { field: i32 }\nenum E { A, B }\n', '.rs');
    expect(decls.references.some((r) => r.name === 'field')).toBe(false);
    expect(decls.references.some((r) => r.name === 'A' || r.name === 'B')).toBe(false);

    const access = await parseFile('b.rs', 'impl S { fn f(&self) { self.field; } }\n', '.rs');
    expect(access.references).toContainEqual(
      expect.objectContaining({ name: 'field', kind: 'reference' })
    );
  });
});

describe('parameter and local binding collection', () => {
  async function bindingNames(path: string, source: string, ext: string): Promise<string[]> {
    const { bindings } = await parseFile(path, source, ext);
    return bindings.map((binding) => binding.name);
  }

  it('collects Go grouped parameters, var specs and range variables', async () => {
    const names = await bindingNames(
      'a.go',
      [
        'package main',
        '',
        'func caller(a, helper int, xs []int) {',
        '\tvar p, q int',
        '\tvar r, s = 1, 2',
        '\tfor _, item := range xs {',
        '\t\t_ = p + q + r + s + item',
        '\t}',
        '}',
        '',
      ].join('\n'),
      '.go'
    );
    expect(names).toEqual(
      expect.arrayContaining(['a', 'helper', 'xs', 'p', 'q', 'r', 's', 'item'])
    );
    expect(names).not.toContain('_');
  });

  it('treats JS/JSX function and arrow parameters as bindings', async () => {
    for (const ext of ['.js', '.jsx']) {
      const { references, bindings } = await parseFile(
        `a${ext}`,
        [
          'function caller(shadowFn) { return shadowFn(); }',
          'const paren = (arrowFn) => arrowFn();',
          'const bare = single => single();',
        ].join('\n'),
        ext
      );
      const names = bindings.map((binding) => binding.name);
      expect(names, ext).toEqual(expect.arrayContaining(['shadowFn', 'arrowFn', 'single']));

      // Only the three calls remain: the declaration-position identifiers are bindings.
      const parameterRefs = references.filter((ref) =>
        ['shadowFn', 'arrowFn', 'single'].includes(ref.name)
      );
      expect(parameterRefs, ext).toHaveLength(3);
      expect(parameterRefs.every((ref) => ref.kind === 'call'), ext).toBe(true);
    }
  });

  it('excludes every name of grouped Go parameters and var specs as references', async () => {
    const { references } = await parseFile(
      'a.go',
      [
        'package main',
        '',
        'func helper() {}',
        '',
        'func caller(a, helper int) {',
        '\tvar p, q int',
        '\tp = q',
        '}',
        '',
      ].join('\n'),
      '.go'
    );

    // `helper` is a grouped parameter name and `q` the second var name: neither is a
    // usage at its declaration position. `p = q` keeps the later `q` as a real reference.
    expect(references.filter((ref) => ref.name === 'helper')).toHaveLength(0);
    const qRefs = references.filter((ref) => ref.name === 'q');
    expect(qRefs).toHaveLength(1);
    expect(qRefs[0]).toMatchObject({ startLine: 7, kind: 'reference' });
  });

  it('stops at maxBindings and flags truncation', async () => {
    const { bindings, bindingsTruncated } = await parseFile(
      'a.js',
      'function f(a, b, c, d, e) { return a + b + c + d + e; }',
      '.js',
      { maxBindings: 2 }
    );
    expect(bindings).toHaveLength(2);
    expect(bindingsTruncated).toBe(true);
  });

  it('does not flag binding truncation when the cap is exactly met', async () => {
    const { bindings, bindingsTruncated } = await parseFile(
      'a.js',
      'function f(a, b) { return a + b; }',
      '.js',
      { maxBindings: 2 }
    );
    expect(bindings).toHaveLength(2);
    expect(bindingsTruncated).toBe(false);
  });

  it('collects Rust for/if-let/match bindings without constants or variants', async () => {
    const names = await bindingNames(
      'a.rs',
      [
        'fn caller(xs: Vec<i32>, opt: Option<i32>) {',
        '    for helper in xs { helper; }',
        '    if let Some(item) = opt { item; }',
        '    match opt { Some(found) => found, None => 0 };',
        '}',
      ].join('\n'),
      '.rs'
    );
    expect(names).toEqual(
      expect.arrayContaining(['xs', 'opt', 'helper', 'item', 'found'])
    );
    expect(names).not.toContain('Some');
    expect(names).not.toContain('None');
  });

  it('collects Rust nested fn and closure parameters and shorthand struct bindings', async () => {
    const { bindings, references } = await parseFile(
      'a.rs',
      [
        'struct Point { width: i32, height: i32 }',
        'fn caller(xs: Vec<i32>, p: Point) {',
        '    for item in xs {',
        '        fn inner(param: i32) { param; }',
        '    }',
        '    let f = |a, b: i32| a + b;',
        '    let g = move |z| z;',
        '    let Point { width } = p;',
        '    let Point { height: renamed } = p;',
        '    width;',
        '    renamed;',
        '}',
      ].join('\n'),
      '.rs'
    );
    const names = bindings.map((binding) => binding.name);
    expect(names).toEqual(
      expect.arrayContaining(['xs', 'p', 'item', 'param', 'a', 'b', 'z', 'width', 'renamed'])
    );
    // A named struct-pattern field (`height: renamed`) is a property name, not a usage.
    expect(references.some((reference) => reference.name === 'height')).toBe(false);
  });

  it('collects Scala val and var locals inside for bodies', async () => {
    const names = await bindingNames(
      'a.scala',
      [
        'def caller(xs: List[Int]) = {',
        '  for (i <- xs) {',
        '    val helper = 1',
        '    var other = 2',
        '    helper + other',
        '  }',
        '}',
      ].join('\n'),
      '.scala'
    );
    expect(names).toEqual(expect.arrayContaining(['helper', 'other']));
  });

  it('collects C and C++ local declarations', async () => {
    const cNames = await bindingNames(
      'a.c',
      'int caller() { int helper = 1; int a, b; helper = a; return b; }\n',
      '.c'
    );
    expect(cNames).toEqual(expect.arrayContaining(['helper', 'a', 'b']));

    const cppNames = await bindingNames(
      'a.cpp',
      'int caller() { auto helper = 1; return helper; }\n',
      '.cpp'
    );
    expect(cppNames).toEqual(expect.arrayContaining(['helper']));
  });

  it('collects Kotlin, Scala and Ruby parameters and locals', async () => {
    const kotlin = await bindingNames(
      'a.kt',
      'fun caller(param: Int) { val helper = 1; val (a, b) = pair; helper; }\n',
      '.kt'
    );
    expect(kotlin).toEqual(expect.arrayContaining(['param', 'helper', 'a', 'b']));

    const scala = await bindingNames(
      'a.scala',
      'def caller(param: Int) = { val helper = 1; helper }\n',
      '.scala'
    );
    expect(scala).toEqual(expect.arrayContaining(['param', 'helper']));

    const ruby = await bindingNames(
      'a.rb',
      'def caller(param, other = 1, *rest, **kw, &blk)\n  param\nend\n',
      '.rb'
    );
    expect(ruby).toEqual(expect.arrayContaining(['param', 'other', 'rest', 'kw', 'blk']));
  });

  it('does not bind a C# type-only parameter', async () => {
    const { bindings } = await parseFile(
      'a.cs',
      'abstract class A { abstract int F(MyType); }\n',
      '.cs'
    );
    expect(bindings.map((binding) => binding.name)).not.toContain('MyType');
  });
});

describe('import binding extraction', () => {
  const summary = (imports: Array<{ source: string; bindings?: Array<{ localName: string; importedName: string | null }> }>) =>
    imports.map((imp) => ({ source: imp.source, bindings: imp.bindings ?? [] }));

  it('extracts TS namespace, default and named import bindings', async () => {
    const { imports } = await parseFile(
      'a.ts',
      [
        "import * as ns from './ns.js';",
        "import def from './def.js';",
        "import { helper, other as h, type T } from './named.js';",
        "import './side.js';",
      ].join('\n'),
      '.ts'
    );

    expect(summary(imports)).toEqual([
      { source: './ns.js', bindings: [{ localName: 'ns', importedName: null }] },
      { source: './def.js', bindings: [{ localName: 'def', importedName: 'default' }] },
      {
        source: './named.js',
        bindings: [
          { localName: 'helper', importedName: 'helper' },
          { localName: 'h', importedName: 'other' },
          { localName: 'T', importedName: 'T' },
        ],
      },
      { source: './side.js', bindings: [] },
    ]);
  });

  it('extracts JS named import aliases', async () => {
    const { imports } = await parseFile(
      'a.js',
      ["import { helper as h } from './lib.js';"].join('\n'),
      '.js'
    );
    expect(summary(imports)).toEqual([
      { source: './lib.js', bindings: [{ localName: 'h', importedName: 'helper' }] },
    ]);
  });

  it('extracts Python module aliases and from-import names', async () => {
    const { imports } = await parseFile(
      'use.py',
      [
        'import lib',
        'import pkg.mod',
        'import pkg.mod as m',
        'from .lib import helper, other as h',
        'from lib import *',
      ].join('\n'),
      '.py'
    );

    expect(summary(imports)).toEqual([
      { source: 'lib', bindings: [{ localName: 'lib', importedName: null }] },
      { source: 'pkg.mod', bindings: [] },
      { source: 'pkg.mod', bindings: [{ localName: 'm', importedName: null }] },
      {
        source: '.lib',
        bindings: [
          { localName: 'helper', importedName: 'helper' },
          { localName: 'h', importedName: 'other' },
        ],
      },
      { source: 'lib', bindings: [] },
    ]);
  });

  it('extracts Java class and static-import names, skipping wildcards', async () => {
    const { imports } = await parseFile(
      'A.java',
      [
        'import a.b.C;',
        'import static a.b.C.member;',
        'import a.b.*;',
        'import static a.b.C.*;',
      ].join('\n'),
      '.java'
    );
    expect(summary(imports)).toEqual([
      { source: 'a.b.C', bindings: [{ localName: 'C', importedName: 'C' }] },
      { source: 'a.b.C.member', bindings: [{ localName: 'member', importedName: 'member' }] },
      { source: 'a.b.*', bindings: [] },
      { source: 'a.b.C.*', bindings: [] },
    ]);
  });

  it('extracts Go package qualifiers and skips dot and blank imports', async () => {
    const { imports } = await parseFile(
      'main.go',
      [
        'package main',
        '',
        'import (',
        '  "fmt"',
        '  m "github.com/x/y"',
        '  . "dot/pkg"',
        '  _ "blank/pkg"',
        ')',
      ].join('\n'),
      '.go'
    );
    expect(summary(imports)).toEqual([
      { source: 'fmt', bindings: [{ localName: 'fmt', importedName: null }] },
      { source: 'github.com/x/y', bindings: [{ localName: 'm', importedName: null }] },
      { source: 'dot/pkg', bindings: [] },
      { source: 'blank/pkg', bindings: [] },
    ]);
  });

  it('extracts Rust use-list, self and item bindings', async () => {
    const { imports } = await parseFile(
      'use.rs',
      [
        'use self::lib;',
        'use self::lib as l;',
        'use self::lib::Thing;',
        'use self::lib::{helper, other as h};',
        'use self::lib::{self, Extra};',
        'use self::lib::*;',
        'mod other;',
      ].join('\n'),
      '.rs'
    );

    expect(summary(imports)).toEqual([
      // Plain paths record the last segment as the imported name; the build turns the
      // module form back into a namespace alias once it resolves the path on disk.
      { source: 'self::lib', bindings: [{ localName: 'lib', importedName: 'lib' }] },
      { source: 'self::lib', bindings: [{ localName: 'l', importedName: 'lib' }] },
      { source: 'self::lib::Thing', bindings: [{ localName: 'Thing', importedName: 'Thing' }] },
      {
        source: 'self::lib',
        bindings: [
          { localName: 'helper', importedName: 'helper' },
          { localName: 'h', importedName: 'other' },
        ],
      },
      {
        source: 'self::lib',
        bindings: [
          { localName: 'lib', importedName: null },
          { localName: 'Extra', importedName: 'Extra' },
        ],
      },
      { source: 'self::lib', bindings: [] },
      { source: 'self::other', bindings: [{ localName: 'other', importedName: null }] },
    ]);
  });

  it('skips nested Rust use lists (one level only)', async () => {
    const { imports } = await parseFile(
      'use.rs',
      ['use self::lib::{inner::{Deep}, Kept};'].join('\n'),
      '.rs'
    );
    expect(summary(imports)).toEqual([
      { source: 'self::lib', bindings: [{ localName: 'Kept', importedName: 'Kept' }] },
    ]);
  });
});

describe('lexical scope spans for bindings', () => {
  it('scopes an arrow parameter to the arrow, not the enclosing symbol', async () => {
    const { bindings } = await parseFile(
      'a.ts',
      ['const f = (p) => {', '  return p;', '};', 'const after = 1;'].join('\n'),
      '.ts'
    );
    const p = bindings.find((binding) => binding.name === 'p')!;
    // 0-based, end-exclusive rows: the arrow_function spans rows 0-2.
    expect(p.scopeStartLine).toBe(0);
    expect(p.scopeEndLine).toBe(2);
    expect(p.scopeEndCol).toBeGreaterThan(0);
  });

  it('gives sibling callbacks disjoint scopes for the same parameter name', async () => {
    const { bindings } = await parseFile(
      'a.ts',
      ['const a = (helper) => helper();', 'const b = (helper) => helper();'].join('\n'),
      '.ts'
    );
    const helpers = bindings.filter((binding) => binding.name === 'helper');
    expect(helpers).toHaveLength(2);
    expect(helpers[0]!.scopeStartLine).toBe(0);
    expect(helpers[0]!.scopeEndLine).toBe(0);
    expect(helpers[1]!.scopeStartLine).toBe(1);
    expect(helpers[1]!.scopeEndLine).toBe(1);
    expect(helpers[0]!.scopeEndLine).toBeLessThan(helpers[1]!.scopeStartLine);
  });

  it('records a symbol-less top-level callback parameter with its own scope', async () => {
    const { bindings } = await parseFile('a.ts', '(p) => p;\n', '.ts');
    const p = bindings.find((binding) => binding.name === 'p')!;
    expect(p.symbolIndex).toBe(-1);
    expect(p.scopeStartLine).toBe(0);
    expect(p.scopeEndLine).toBe(0);
  });

  it('distinguishes a block-scoped const from a function-scoped var', async () => {
    const { bindings } = await parseFile(
      'a.ts',
      ['function f() {', '  { const x = 1; var y = 2; }', '}'].join('\n'),
      '.ts'
    );
    const x = bindings.find((binding) => binding.name === 'x')!;
    const y = bindings.find((binding) => binding.name === 'y')!;
    expect(x.scopeStartLine).toBe(1);
    expect(x.scopeEndLine).toBe(1);
    // `var` binds the function body.
    expect(y.scopeStartLine).toBe(0);
    expect(y.scopeEndLine).toBe(2);
  });

  it('scopes a Python comprehension target to the comprehension', async () => {
    const { bindings } = await parseFile(
      'a.py',
      ['ys = [', '    y for y in items', ']'].join('\n'),
      '.py'
    );
    const y = bindings.find((binding) => binding.name === 'y')!;
    expect(y.scopeStartLine).toBe(0);
    expect(y.scopeEndLine).toBe(2);
  });

  it('scopes a Java parameter to its method and a local to its block', async () => {
    const { bindings } = await parseFile(
      'A.java',
      [
        'class A {',
        '  void f(int helper) {',
        '    helper();',
        '  }',
        '  void g() { int helper = 1; helper(); }',
        '}',
      ].join('\n'),
      '.java'
    );
    const helpers = bindings.filter((binding) => binding.name === 'helper');
    expect(helpers).toHaveLength(2);
    expect(helpers[0]!.scopeStartLine).toBe(1);
    expect(helpers[0]!.scopeEndLine).toBe(3);
    expect(helpers[1]!.scopeStartLine).toBe(4);
    expect(helpers[1]!.scopeEndLine).toBe(4);
  });

  it('scopes Go range names to the loop', async () => {
    const { bindings } = await parseFile(
      'main.go',
      [
        'package main',
        '',
        'func f(xs []int) {',
        '\tfor key, val := range xs {',
        '\t\t_, _ = key, val',
        '\t}',
        '}',
      ].join('\n'),
      '.go'
    );
    const key = bindings.find((binding) => binding.name === 'key')!;
    const val = bindings.find((binding) => binding.name === 'val')!;
    expect(key.scopeStartLine).toBe(3);
    expect(key.scopeEndLine).toBe(5);
    expect(val.scopeStartLine).toBe(3);
  });
});

describe('computed method names and Go range bindings', () => {
  it('emits no symbol for computed, string or numeric method names (C8)', async () => {
    const { symbols } = await parseFile(
      'a.ts',
      [
        'class K {',
        "  ['computed']() {}",
        "  'named'() {}",
        '  42() {}',
        '  real() {}',
        '}',
      ].join('\n'),
      '.ts'
    );
    const names = symbols.map((symbol) => symbol.name);
    expect(names).toContain('K');
    expect(names).toContain('real');
    expect(names.some((name) => name.includes('computed'))).toBe(false);
    expect(names).not.toContain('named');
    expect(names).not.toContain("'named'");
    expect(names).not.toContain('42');
  });

  it('treats Go range names as bindings, not references (C9)', async () => {
    const { references, bindings } = await parseFile(
      'main.go',
      [
        'package main',
        '',
        'func f(xs []int) {',
        '\tfor key, val := range xs {',
        '\t\tkey()',
        '\t\tval()',
        '\t}',
        '}',
      ].join('\n'),
      '.go'
    );
    const keyRefs = references.filter((ref) => ref.name === 'key');
    const valRefs = references.filter((ref) => ref.name === 'val');
    // Only the calls remain; the range clause declares the names.
    expect(keyRefs).toHaveLength(1);
    expect(keyRefs[0]!.kind).toBe('call');
    expect(valRefs).toHaveLength(1);
    expect(valRefs[0]!.kind).toBe('call');
    expect(bindings.map((binding) => binding.name)).toEqual(
      expect.arrayContaining(['key', 'val'])
    );
  });
});
