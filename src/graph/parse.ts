import { Parser, Language, type Node as SyntaxNode } from 'web-tree-sitter';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  LANGUAGE_CONFIGS,
  langForExt,
  COMMON_CALL_NODES,
  DEFAULT_BLOCK_SCOPE_NODES,
  DEFAULT_FUNCTION_SCOPE_NODES,
  type LanguageConfig,
  type NormalizedKind,
} from '../parser/languages.js';
import type { ReferenceKind } from '../types.js';
import { CALL_REFERENCE_KINDS, INTERNAL_SYMBOL_KINDS } from './taxonomy.js';
import { buildSpanLineIndex, innermostContaining } from './span-index.js';

export interface ParsedSymbol {
  name: string;
  kind: string;
  startLine: number;
  endLine: number;
  /** 0-based tree-sitter column where the declaration's span starts. */
  startCol: number;
  /** 0-based tree-sitter column one past where the declaration's span ends. */
  endCol: number;
  /** 1-based line of the declaration's name token. */
  nameLine: number;
  /** 0-based column of the name token's first character. */
  nameStartCol: number;
  /** 0-based column one past the name token's final character. */
  nameEndCol: number;
  exported: boolean;
  complexity: number;
  /** Comment block immediately preceding the declaration (D-27c), stripped
   *  of comment markers, clamped at 400 chars. '' when none — comment-thin
   *  repos degrade gracefully (KSRC-03). */
  docstring: string;
}

/** A local name an import binds to a module. `importedName` is `default` for a default
 *  import and null for a namespace/module binding (`import * as ns`, Python `import mod`,
 *  Rust `use ... as ns`). These feed `import_bindings`, so a qualified call such as
 *  `ns.helper()` can find the imported file's unique exported member. */
export interface ParsedImportBinding {
  localName: string;
  importedName: string | null;
}

export interface ParsedImport {
  source: string;
  /** Java only: `import static a.b.C.member;` — the last segment is a member. */
  isStatic?: boolean;
  /** Local namespace/module aliases this import introduces, when the grammar exposes them. */
  bindings?: ParsedImportBinding[];
}

/** One identifier occurrence found in a parsed file (Task 1.2). */
export interface ParsedReference {
  name: string;
  kind: ReferenceKind;
  /** 1-based line of the identifier, matching `ParsedSymbol.nameLine`. */
  startLine: number;
  /** 0-based column of the identifier's first character. */
  startCol: number;
  /** 1-based line one past the identifier. */
  endLine: number;
  /** 0-based column one past the identifier. */
  endCol: number;
  /** For member/field calls: the text before the final separator (`obj` in `obj.run()`). */
  receiver?: string;
  /** Best-effort type of `receiver` from an enclosing parameter/local annotation. */
  receiverType?: string;
}

export interface ParseOptions {
  /** Hard cap on emitted occurrences; truncation is reported. Defaults to 20_000. */
  maxReferences?: number;
  /** Hard cap on emitted parameter/local bindings; truncation is reported. Defaults to 20_000. */
  maxBindings?: number;
  /**
   * Names to keep for plain `reference`/`type` occurrences. Calls, constructions, JSX,
   * extends and implements are always kept so an incremental build retains unchanged
   * callers.
   */
  nameFilter?: ReadonlySet<string>;
  /** Rethrow missing grammars and parse errors instead of returning an empty result. */
  strict?: boolean;
}

export interface ParseResult {
  symbols: ParsedSymbol[];
  imports: ParsedImport[];
  references: ParsedReference[];
  referencesTruncated: boolean;
  /** Parameter/local binding names, owned by the symbol whose body declares them (v9). */
  bindings: ParsedBinding[];
  /** Whether the per-file binding cap was hit. */
  bindingsTruncated: boolean;
  /** True when parsing could not produce a tree. Callers must keep the file's existing rows
   *  and hash instead of treating the empty arrays as a successful parse. */
  failed: boolean;
}

/**
 * A parameter or local binding name. `symbolIndex` points into `ParseResult.symbols`
 * (the same order `build.ts` inserts them), so the builder can translate it to the
 * persisted symbol id without a second lookup.
 */
export interface ParsedBinding {
  name: string;
  /** 0-based tree-sitter row of the binding name. */
  startLine: number;
  /** 0-based tree-sitter column of the binding name. */
  startCol: number;
  /** 0-based tree-sitter row where the binding name ends. */
  endLine: number;
  /** 0-based tree-sitter column one past the binding name. */
  endCol: number;
  /** 0-based lexical scope this binding lives in, end-exclusive (schema v12). */
  scopeStartLine: number;
  scopeStartCol: number;
  scopeEndLine: number;
  scopeEndCol: number;
  /** Index into `ParseResult.symbols` of the innermost enclosing declaration, or -1 when no
   *  symbol owns the binding (a top-level callback parameter). */
  symbolIndex: number;
}

function emptyParseResult(failed = false): ParseResult {
  return {
    symbols: [],
    imports: [],
    references: [],
    referencesTruncated: false,
    bindings: [],
    bindingsTruncated: false,
    failed,
  };
}

let _initPromise: Promise<void> | null = null;
function initOnce(): Promise<void> {
  if (!_initPromise) {
    _initPromise = Parser.init();
  }
  return _initPromise;
}

const __dirname = dirname(fileURLToPath(import.meta.url));
const WASM_DIR = resolve(__dirname, '../../.tree-sitter');

const langCache = new Map<string, Promise<Language>>();

async function getLanguage(langKey: string): Promise<Language> {
  if (langCache.has(langKey)) return langCache.get(langKey)!;

  const config = LANGUAGE_CONFIGS[langKey];
  if (!config) throw new Error(`Unsupported language: ${langKey}`);

  const promise = (async () => {
    await initOnce();
    const wasmPath = join(WASM_DIR, config.wasmFile);
    if (!existsSync(wasmPath)) {
      throw new GrammarUnavailableError(langKey, wasmPath);
    }
    return Language.load(readFileSync(wasmPath));
  })();

  langCache.set(langKey, promise);
  return promise;
}

const parserCache = new Map<Language, Parser>();

// Extension -> language resolution uses the single source of truth exported
// from languages.ts (EXT_TO_LANG / langForExt), shared with build.ts.

async function getParser(lang: Language): Promise<Parser> {
  let p = parserCache.get(lang);
  if (!p) {
    p = new Parser();
    p.setLanguage(lang);
    parserCache.set(lang, p);
  }
  return p;
}

export async function parseFile(
  filePath: string,
  content: string,
  extHint?: string,
  opts: ParseOptions = {}
): Promise<ParseResult> {
  const ext = extHint ?? filePath.slice(filePath.lastIndexOf('.'));

  const langKey = langForExt(ext);
  if (!langKey) return emptyParseResult();

  try {
    const lang = await getLanguage(langKey);
    const parser = await getParser(lang);
    const tree = parser.parse(content);
    if (!tree) {
      if (opts.strict) throw new Error(`No parse tree for ${filePath} (${langKey})`);
      return emptyParseResult(true);
    }
    // The tree lives in the tree-sitter WASM heap. Without an explicit delete it
    // outlives the call, and a large repository exhausts that heap mid-build
    // (`RuntimeError: memory access out of bounds`), after which every later
    // parse in the process fails. Everything below copies into plain objects, so
    // the tree is safe to free as soon as this function returns.
    try {
      if (opts.strict && tree.rootNode.hasError) {
        throw new Error(`Parse error for ${filePath} (${langKey})`);
      }

      const symbols: ParsedSymbol[] = [];
      const imports: ParsedImport[] = [];

      collectSymbols(tree.rootNode, symbols, langKey);
      collectImports(tree.rootNode, imports, langKey);

      const config = LANGUAGE_CONFIGS[langKey];
      const references: ParsedReference[] = [];
      let referencesTruncated = false;
      if (config) {
        referencesTruncated = collectReferences(
          tree.rootNode,
          references,
          symbols,
          config,
          langKey,
          opts
        );
      }

      const bindings: ParsedBinding[] = [];
      const bindingsTruncated = collectBindings(
        tree.rootNode,
        symbols,
        bindings,
        opts.maxBindings ?? 20_000,
        config,
        langKey
      );

      return {
        symbols,
        imports,
        references,
        referencesTruncated,
        bindings,
        bindingsTruncated,
        failed: false,
      };
    } finally {
      tree.delete();
    }
  } catch (e) {
    // Missing grammar (e.g. a language whose .wasm isn't vendored) is not an
    // error — skip the file silently. Real parse errors are logged. `strict`
    // callers (tests, one-shot analysis) get the failure instead.
    if (opts.strict) throw e;
    if (e instanceof GrammarUnavailableError) return emptyParseResult(true);
    console.error(`Parsing error for ${filePath} (${langKey}):`, e);
    return emptyParseResult(true);
  }
}

/** Thrown when a language's tree-sitter grammar .wasm isn't vendored. */
class GrammarUnavailableError extends Error {
  constructor(langKey: string, wasmPath: string) {
    super(`Grammar not available for ${langKey}: ${wasmPath}`);
    this.name = 'GrammarUnavailableError';
  }
}

/** Elixir defines a module or function with a `call` whose target is the keyword. */
const ELIXIR_DEFINITION_KEYWORDS: ReadonlySet<string> = new Set([
  'defmodule',
  'def',
  'defp',
  'defmacro',
]);

/**
 * Elixir's `defmodule`/`def`/`defp`/`defmacro` are `call` nodes, not declaration node
 * types, so the generic nodeMap cannot express them. The called keyword decides the
 * kind; the first argument carries the name (a bare identifier, an `alias`, or the
 * callee of a parameterised `def run(x)`).
 */
function elixirDefinitionSymbol(node: SyntaxNode): ParsedSymbol | null {
  const target = node.childForFieldName('target');
  if (!target || !ELIXIR_DEFINITION_KEYWORDS.has(target.text)) return null;
  // The argument list is an `arguments` node but not a named field in this grammar.
  const args = node.namedChildren.find((child) => child.type === 'arguments');
  const first = args?.namedChildren[0];
  if (!first) return null;
  const nameNode =
    first.type === 'call'
      ? first.childForFieldName('target') ??
        first.namedChildren.find((child) => child.type === 'identifier')
      : first;
  if (!nameNode) return null;

  return {
    name: nameNode.text,
    kind: target.text === 'defmodule' ? 'class' : 'method',
    startLine: node.startPosition.row,
    endLine: node.endPosition.row,
    startCol: node.startPosition.column,
    endCol: node.endPosition.column,
    nameLine: nameNode.startPosition.row + 1,
    nameStartCol: nameNode.startPosition.column,
    nameEndCol: nameNode.endPosition.column,
    // `defp` is the module-private form; every other definition is importable.
    exported: target.text !== 'defp',
    complexity: calculateComplexity(node),
    docstring: extractDocstring(node),
  };
}

/**
 * Emit one symbol per DIRECT declarator of a lexical declaration, using each declarator's own
 * span: a nested `const` inside the initializer must not inherit the outer declaration's span.
 * The declarations inside an initializer (a callback, an IIFE) are then collected as their own
 * non-exported symbols.
 */
function collectLexicalSymbols(
  declaration: SyntaxNode,
  out: ParsedSymbol[],
  langKey: string,
  exported: boolean,
  docNode: SyntaxNode
): void {
  const declarators = declaration.namedChildren.filter(
    (child) => child.type === 'variable_declarator'
  );
  for (const declarator of declarators) {
    const nameNode = declarator.childForFieldName('name');
    if (nameNode && nameNode.type === 'identifier') {
      out.push({
        name: nameNode.text,
        kind: 'const',
        startLine: declarator.startPosition.row,
        endLine: declarator.endPosition.row,
        startCol: declarator.startPosition.column,
        endCol: declarator.endPosition.column,
        nameLine: nameNode.startPosition.row + 1,
        nameStartCol: nameNode.startPosition.column,
        nameEndCol: nameNode.endPosition.column,
        exported,
        // Not 0: `const fn = () => {...}` is how most TS/JS functions are declared,
        // and hotspot score is fanIn * complexity * (1 + churn).
        complexity: calculateComplexity(declarator),
        docstring: extractDocstring(docNode),
      });
    }
  }
  for (const declarator of declarators) {
    const value = declarator.childForFieldName('value');
    if (value) collectSymbols(value, out, langKey);
  }
}

function collectSymbols(node: SyntaxNode, out: ParsedSymbol[], langKey: string): void {
  const config = LANGUAGE_CONFIGS[langKey];
  if (!config) return;
  const kind = node.type;

  if (kind === 'export_statement') {
    const child = node.firstNamedChild;
    if (child) {
      const normalized = config.nodeMap[child.type];
      if (normalized) {
        // Docstring comments are siblings of the export_statement itself, not
        // of the inner declaration — walk from the outer node.
        const sym = nodeToSymbol(child, langKey, node);
        if (sym) {
          sym.exported = true;
          out.push(sym);
        }
      } else if (child.type === 'lexical_declaration') {
        collectLexicalSymbols(child, out, langKey, true, node);
      }
      // The declaration itself was handled above, so descend into its children —
      // never into it again, or it would be added twice. A class body gives its
      // methods (exported with the class); a function body, a `namespace` body and
      // a `module` body give their nested declarations. Without this, `export
      // function f(){ function inner(){} }` indexed no `inner` at all while the
      // same code without `export` did. Lexical declarations are skipped: their
      // declarators (and any function in an initializer) were already descended by
      // `collectLexicalSymbols`.
      if (child.type !== 'lexical_declaration') {
        for (let i = 0; i < child.childCount; i++) {
          const c = child.child(i);
          if (c) collectSymbols(c, out, langKey);
        }
      }
    }
    return;
  }

  if (langKey === 'elixir' && kind === 'call') {
    const sym = elixirDefinitionSymbol(node);
    if (sym) out.push(sym);
    // Deliberately no return: a `defmodule` body nests further `def` calls, and this
    // function descends at its END.
  }

  const normalized = config.nodeMap[kind];
  // TS/JS `method_definition` also matches object-literal members (`{ m() {} }`).
  // Those are values, not declarations: emitting one would create a phantom
  // method carrying the surrounding object's exported state.
  const objectLiteralMethod =
    kind === 'method_definition' &&
    (langKey === 'typescript' || langKey === 'javascript') &&
    !isClassBodyMethod(node);
  if (normalized && !objectLiteralMethod) {
    const sym = nodeToSymbol(node, langKey);
    if (sym) out.push(sym);
  } else if (kind === 'lexical_declaration') {
    collectLexicalSymbols(node, out, langKey, false, node);
    return;
  }

  for (let i = 0; i < node.childCount; i++) {
    const c = node.child(i);
    if (c) collectSymbols(c, out, langKey);
  }
}

/** Docstring capture (D-27c): walk previousNamedSibling backwards collecting
 *  consecutive comment nodes, stopping at the first non-comment sibling.
 *  Strip comment markers per line, drop blank lines, clamp at 400 chars
 *  (OQ-12 — POC docstring cap). '' when the symbol has no preceding comment
 *  (comment-thin repos degrade gracefully — KSRC-03). */
function extractDocstring(node: SyntaxNode): string {
  const parts: string[] = [];
  let sibling: SyntaxNode | null = node.previousNamedSibling;
  while (sibling && sibling.type.includes('comment')) {
    parts.unshift(sibling.text);
    sibling = sibling.previousNamedSibling;
  }
  if (parts.length === 0) return '';
  const stripped = parts
    .join('\n')
    .split('\n')
    .map((line) =>
      line
        .replace(/^\s*\/\/\s?/, '')
        .replace(/^\s*\/\*+\s?/, '')
        .replace(/\s*\*+\/\s*$/, '')
        .replace(/^\s*\*+\s?/, '')
        .trimEnd()
    )
    .filter((line) => line.length > 0);
  const text = stripped.join('\n');
  return text.length > 400 ? text.slice(0, 400) : text;
}

function calculateComplexity(node: SyntaxNode): number {
  const text = node.text;
  const patterns = [/\bif\b/g, /\bfor\b/g, /\bwhile\b/g, /\bswitch\b/g, /&&/g, /\|\|/g, /\?/g];
  let count = 1;
  for (const p of patterns) {
    const matches = text.match(p);
    if (matches) count += matches.length;
  }
  return count;
}

/**
 * Issue #13: a language without an `export` keyword never produces an
 * `export_statement`, so its symbols stayed exported = false and the edge builder —
 * which needs an exported symbol on both sides — skipped every one of its files. A
 * Java member is importable unless it is private.
 */
function isExportedByDefault(node: SyntaxNode, config: LanguageConfig, name: string): boolean {
  // Two languages decide visibility by the NAME rather than by a modifier: Go exports what is
  // capitalised, Dart hides what starts with an underscore.
  if (config.exportedByCapitalisation) return /^[A-Z]/.test(name);
  if (config.hiddenByPrefix) return !name.startsWith(config.hiddenByPrefix);
  // Rust is the inverse case: `pub` marks what is importable, so no modifier means private.
  // Reading it with the Java rule would have exported every private item in the crate.
  if (config.exportedByVisibility) {
    const visibility = node.namedChildren.find((child) => child.type === 'visibility_modifier');
    return visibility ? visibility.text.trim().startsWith(config.exportedByVisibility) : false;
  }
  if (!config.exportedByDefault) return false;
  const modifiers =
    node.childForFieldName('modifiers') ?? node.namedChildren.find((c) => c.type === 'modifiers');
  if (modifiers) return !/\bprivate\b/.test(modifiers.text);
  // C and C++ mark the file-scope symbols with `static` where Java uses `private`.
  const storage = node.namedChildren.find((c) => c.type === 'storage_class_specifier');
  if (storage) return !/\bstatic\b/.test(storage.text);
  return true;
}

function isClassLike(node: SyntaxNode): boolean {
  return (
    node.type === 'class_declaration' ||
    node.type === 'abstract_class_declaration' ||
    node.type === 'class' ||
    // Still a visibility boundary for a class expression nested inside an object literal.
    node.type === 'object'
  );
}

/**
 * TS/JS `method_definition` is used for both class members and object-literal
 * members. A method is a declaration only when a `class_body` is reached before
 * any object literal/pattern.
 */
function isClassBodyMethod(node: SyntaxNode): boolean {
  let cur: SyntaxNode | null = node.parent;
  while (cur) {
    if (cur.type === 'class_body') return true;
    if (cur.type === 'object' || cur.type === 'object_pattern') return false;
    cur = cur.parent;
  }
  return false;
}

/**
 * TS/JS methods carry no `export` keyword of their own: a method is importable when its enclosing
 * class (or object literal) is exported. Walk to the nearest class-like ancestor, then look for
 * the export_statement that wraps IT. Stopping at a nested class matters: a class declared inside
 * a method of an exported class is local, not exported.
 */
function isExportedMethod(node: SyntaxNode): boolean {
  let owner: SyntaxNode | null = node.parent;
  while (owner && !isClassLike(owner)) owner = owner.parent;
  if (!owner) return false;
  let ancestor: SyntaxNode | null = owner.parent;
  while (ancestor) {
    if (ancestor.type === 'export_statement') return true;
    if (isClassLike(ancestor)) return false;
    ancestor = ancestor.parent;
  }
  return false;
}

function nodeToSymbol(
  node: SyntaxNode,
  langKey: string,
  docNode: SyntaxNode = node
): ParsedSymbol | null {
  const config = LANGUAGE_CONFIGS[langKey];
  if (!config) return null;
  let name: string | null = null;
  let nameNode: SyntaxNode | null = null;

  // Rust's `impl` block names the implemented type through its `type` field; the `trait`
  // field names the trait in `impl Trait for Type`. The container is keyed by the type a
  // receiver and the struct share, so generics are reduced to their base identifier.
  if (langKey === 'rust' && node.type === 'impl_item') {
    const typeNode = node.childForFieldName('type');
    if (typeNode) {
      const base =
        typeNode.type === 'generic_type'
          ? typeNode.childForFieldName('type') ?? typeNode
          : typeNode;
      // `impl crate::models::Service` names the container by the implemented type's final
      // path segment, the same name a receiver and the struct carry. The final segment node
      // (when the grammar exposes one) also gives the container an accurate name span.
      const finalSegment =
        base.type === 'scoped_type_identifier'
          ? [...base.namedChildren]
              .reverse()
              .find((c) => c.type === 'type_identifier' || c.type === 'identifier')
          : undefined;
      name = finalSegment ? finalSegment.text : base.text;
      nameNode = finalSegment ?? base;
    }
  }

  for (const field of config.nameFields) {
    const n = node.childForFieldName(field);
    if (n) {
      // A computed/string/number method name is an expression, not an identifier: emitting its
      // text created phantom symbols named `['computed']` or `'literal'`.
      if (
        n.type === 'computed_property_name' ||
        ((n.type === 'string' || n.type === 'number') && node.type === 'method_definition')
      ) {
        return null;
      }
      // C/C++: declarator field yields a function_declarator whose .text
      // includes the parameter list (e.g. "my_func()"). Descend to the
      // inner declarator identifier to get the bare name.
      if (n.type === 'function_declarator') {
        const inner = n.childForFieldName('declarator');
        if (inner) {
          name = inner.text;
          nameNode = inner;
          break;
        }
      }
      name = n.text;
      nameNode = n;
      break;
    }
  }

  if (!name) {
    // Fallback: some grammars (kotlin, dart, etc.) name declarations via a
    // type_identifier/identifier child rather than a `name` field.
    const id = node.namedChildren.find(
      (c) => c.type === 'type_identifier' || c.type === 'identifier' || c.type === 'simple_identifier'
    );
    if (id) {
      name = id.text;
      nameNode = id;
    }
  }

  if (!name) {
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c && c.type === 'identifier') {
        name = c.text;
        nameNode = c;
        break;
      }
    }
  }

  if (!name) return null;
  nameNode ??= node;

  const exportedByDefault = isExportedByDefault(node, config, name);
  const exported =
    node.type === 'method_definition' && (langKey === 'typescript' || langKey === 'javascript')
      ? exportedByDefault || isExportedMethod(node)
      : exportedByDefault;

  return {
    name,
    kind: config.nodeMap[node.type] || 'unknown',
    startLine: node.startPosition.row,
    endLine: node.endPosition.row,
    startCol: node.startPosition.column,
    endCol: node.endPosition.column,
    nameLine: nameNode.startPosition.row + 1,
    nameStartCol: nameNode.startPosition.column,
    nameEndCol: nameNode.endPosition.column,
    exported,
    complexity: calculateComplexity(node),
    docstring: extractDocstring(docNode),
  };
}

function collectImports(node: SyntaxNode, out: ParsedImport[], langKey: string): void {
  // Issue #20. Python's imports carry no `source` field: `import a.b, c.d` has one `dotted_name`
  // per module (an `aliased_import` when there is an `as`), and `from .mod import x` is an
  // `import_from_statement` whose `module_name` field is a `relative_import` or a `dotted_name` —
  // its other `dotted_name` children are the imported NAMES, so the field is the only safe reading.
  // Shapes measured against the grammar; before this branch Python produced no import rows at all,
  // which is why setting its export flag alone would have changed nothing.
  // Issue #20, Kotlin and Scala: the package-plus-dotted-import shape Java has, under their own
  // node names. Scala spells its wildcard `_`, rewritten to the `*` the shared resolver understands;
  // `import a.b.{C, D}` is read down to its package, which is the module that exists on disk.
  if (langKey === 'kotlin' && node.type === 'import_header') {
    const dotted = node.namedChildren
      .filter((child) => child.type === 'identifier')
      .map((child) => child.text)
      .join('.');
    if (dotted) {
      // `import a.b.*` carries the star as its own token, outside the identifier child.
      out.push({ source: /\*$/.test(node.text.trim()) ? `${dotted}.*` : dotted });
    }
    return;
  }
  if (langKey === 'scala' && node.type === 'import_declaration') {
    const path = node.childForFieldName('path');
    const segments = [path, ...node.namedChildren.filter((child) => child.type === 'identifier')]
      .filter((child) => child !== null && child !== undefined)
      .map((child) => (child as { text: string }).text)
      .filter((text, index, all) => all.indexOf(text) === index);
    if (segments.length > 0) {
      // `import a.b._` carries the underscore as its own token, outside the identifier children.
      const wildcard = /(^|\.)_\s*$/.test(node.text.trim().replace(/[;\s]+$/, ''));
      out.push({ source: wildcard ? `${segments.join('.')}.*` : segments.join('.') });
    }
    return;
  }

  // Issue #20, C#. `using System.Text;` is a `using_directive` whose namespace is a `qualified_name`
  // child; the alias form (`using S = System.String;`) carries the alias as an `identifier` and the
  // namespace as that same child, so the child is the thing to read.
  if (langKey === 'c_sharp' && node.type === 'using_directive') {
    const qualified = node.namedChildren.find((child) => child.type === 'qualified_name');
    if (qualified) out.push({ source: qualified.text });
    return;
  }

  // Issue #20, Swift, PHP and Elixir. Each was measured against its grammar: Swift's `import` is an
  // `import_declaration` whose identifier child names a module; PHP's `require`/`include` family are
  // four node types whose argument is a `string` (the `__DIR__ . '/x.php'` form is a
  // binary_expression, which is a path the parser cannot know); Elixir's `alias` and `import` are
  // `call`s whose `arguments` hold the dotted module.
  if (langKey === 'swift' && node.type === 'import_declaration') {
    const identifier = node.namedChildren.find((child) => child.type === 'identifier');
    if (identifier) out.push({ source: identifier.text });
    return;
  }
  if (
    langKey === 'php' &&
    (node.type === 'require_expression' ||
      node.type === 'require_once_expression' ||
      node.type === 'include_expression' ||
      node.type === 'include_once_expression')
  ) {
    const literal = node.namedChildren.find((child) => child.type === 'string');
    if (literal) out.push({ source: literal.text.replace(/^['"]|['"]$/g, '') });
    return;
  }
  if (langKey === 'elixir' && node.type === 'call') {
    const name = node.namedChildren.find((child) => child.type === 'identifier');
    const args = node.namedChildren.find((child) => child.type === 'arguments');
    const module = args?.namedChildren.find((child) => child.type === 'alias');
    if ((name?.text === 'alias' || name?.text === 'import') && module) {
      out.push({ source: module.text });
    }
    // No early return: Elixir nests these calls inside a `defmodule ... do_block`, and returning
    // here skipped every alias and import in the file. (Third time this shape bit: the descent is
    // at the end of this function, so any `return` on a node that can contain the interesting ones
    // silently swallows them.)
  }

  // Issue #20, Go. `import_spec` carries the quoted package path in its `path` field; a
  // single-import declaration (`import "fmt"`) has the literal directly.
  // Gated on the node types on purpose: this function recurses at its END, so an ungated `return`
  // for a language swallows the whole walk — which is how the first version of this branch produced
  // no Go imports at all.
  if (langKey === 'go' && (node.type === 'import_spec' || node.type === 'import_declaration')) {
    if (node.type === 'import_spec') {
      const literal = node.childForFieldName('path');
      if (literal) {
        const path = literal.text.replace(/^"|"$/g, '');
        const bindings = goImportBindings(node.childForFieldName('name'), path);
        out.push({ source: path, ...(bindings.length > 0 ? { bindings } : {}) });
      }
    } else if (!node.namedChildren.some((child) => child.type === 'import_spec_list')) {
      // `import "fmt"` — the only form whose literal is a DIRECT child of the declaration.
      const literal = node.namedChildren.find((child) => child.type === 'interpreted_string_literal');
      if (literal) {
        const path = literal.text.replace(/^"|"$/g, '');
        out.push({
          source: path,
          bindings: [{ localName: lastPathSegment(path), importedName: null }],
        });
      }
    }
    // Deliberately no early return: this function descends at its END, and an `import_declaration`
    // CONTAINS the `import_spec` nodes. Returning here visited neither of them.
  }

  // Issue #20, Lua and Bash. Both are calls: `require('mod.sub')` is a `function_call` named
  // `require`, and `source ./x.sh` a `command` named `source` (or `.`) with the path as its
  // argument.
  if (langKey === 'lua' && node.type === 'function_call') {
    const name = node.childForFieldName('name');
    const args = node.childForFieldName('arguments');
    if (name?.text === 'require' && args) {
      const literal = args.namedChildren.find((child) => child.type === 'string');
      if (literal) out.push({ source: literal.text.replace(/^['"]|['"]$/g, '') });
    }
    // No early return: `require('mod')` can itself be an argument of another call, and returning
    // here skipped every import inside one. (Fourth instance of this trap.)
  }
  if ((langKey === 'bash' || langKey === 'sh') && node.type === 'command') {
    const name = node.childForFieldName('name');
    if (name?.text !== 'source' && name?.text !== '.') return;
    const argument = node.childForFieldName('argument');
    if (argument) out.push({ source: argument.text });
    return;
  }

  // Issue #20, Dart. The quoted URI sits under an `import_or_export`; `package:` URIs name a
  // dependency and are left to the external verdict.
  if (langKey === 'dart' && node.type === 'import_or_export') {
    const literal = node.descendantsOfType?.('string_literal')?.[0];
    if (!literal) return;
    const uri = literal.text.replace(/^['"]|['"]$/g, '');
    if (!uri.startsWith('package:')) out.push({ source: uri });
    return;
  }

  // Issue #20, the C family. `#include "x.h"` is a `preproc_include` whose `path` field is a
  // string_literal; `<x.h>` is a system_lib_string and names no file in this repository, so it
  // produces no row at all.
  if ((langKey === 'c' || langKey === 'cpp' || langKey === 'objc') && node.type === 'preproc_include') {
    const included = node.childForFieldName('path');
    if (included && included.type === 'string_literal') {
      out.push({ source: included.text.replace(/^"|"$/g, '') });
    }
    return;
  }

  // Issue #20, Ruby. `require_relative 'helper'` is a `call` to that method with the path in its
  // argument list. It is normalised to `./helper` so that a miss is broken by the same rule every
  // relative import uses; a bare `require 'json'` stays bare and is left to the external verdict.
  if (langKey === 'ruby' && node.type === 'call') {
    const method =
      node.childForFieldName('method') ?? node.namedChildren.find((child) => child.type === 'identifier');
    const args = node.childForFieldName('arguments');
    if (!method || !args) return;
    // (A call with no method or arguments cannot be a require; the descent continues because a
    // `call` can nest, so this returns only when there is nothing to read.)
    const literal = args.namedChildren.find((child) => child.type === 'string');
    if (!literal) return;
    const text = literal.text.replace(/^['"]|['"]$/g, '');
    if (method.text === 'require_relative') {
      out.push({ source: text.startsWith('.') ? text : `./${text}` });
    } else if (method.text === 'require') {
      // Kept as written: `./x` is relative to the file, anything else is a gem or the standard
      // library and becomes an external row like `import express` or `import os` do elsewhere.
      out.push({ source: text });
    }
    // No early return: this function descends at its END, and a `call` can contain nested calls.
  }

  // Issue #20, Rust. Measured shapes: `use crate::a::b;` is a `use_declaration` whose `argument`
  // field holds the path; `use a::b::{C, D};` is a `scoped_use_list` whose text carries the braces;
  // and `mod helpers;` is a `mod_item` naming a sibling file (`mod x { .. }` names none).
  if (langKey === 'rust' && (node.type === 'use_declaration' || node.type === 'mod_item')) {
    if (node.type === 'mod_item') {
      const name = node.childForFieldName('name');
      const inline = node.namedChildren.some((child) => child.type === 'declaration_list');
      if (name && !inline) {
        out.push({
          source: `self::${name.text}`,
          // `mod lib;` introduces the sibling module under its own name.
          bindings: [{ localName: name.text, importedName: null }],
        });
        return;
      }
      // An INLINE `mod tests { use crate::x; }` declares no file, but it CONTAINS real imports.
      // Returning here — which this did — meant the canonical Rust test module produced no rows at
      // all. Fall through so the descent reaches them.
    } else {
      const argument = node.childForFieldName('argument');
      if (argument) {
        const source = argument.text
          .replace(/\s*::\s*\{[\s\S]*$/, '') // use a::b::{C, D};
          .replace(/\s*::\s*\*$/, '') // use a::b::*;
          .replace(/\s+as\s+[\s\S]*$/, '') // use a::b as c;
          .trim();
        if (source) {
          const bindings = rustUseBindings(argument, source);
          out.push({ source, ...(bindings.length > 0 ? { bindings } : {}) });
        }
      }
      return;
    }
  }

  if (
    langKey === 'python' &&
    (node.type === 'import_statement' || node.type === 'import_from_statement')
  ) {
    // Python module bindings: `import lib` binds `lib` to the resolved module file, and
    // `import pkg.mod as m` binds `m` to `pkg/mod.py`. A bare `import pkg.mod` binds the
    // PACKAGE `pkg`, not the resolved `pkg/mod.py`, so it records no binding; a
    // `from lib import helper` imports a member, not a module alias, so it records none.
    if (node.type === 'import_statement') {
      for (const child of node.namedChildren) {
        if (child.type === 'dotted_name') {
          // `import lib` binds `lib` to the module file. `import pkg.mod` binds the PACKAGE
          // `pkg`, not the module file `pkg/mod.py`, so a namespace call through it cannot be
          // attributed to that file; it records no binding rather than guessing.
          const simple = !child.text.includes('.');
          out.push({
            source: child.text,
            bindings: simple ? [{ localName: child.text, importedName: null }] : [],
          });
        } else if (child.type === 'aliased_import') {
          // `import pkg.mod as m` names pkg.mod; the alias is not part of the path.
          const alias = child.namedChildren.filter((c) => c.type === 'identifier').pop();
          out.push({
            source: child.text.replace(/\s+as\s+[\s\S]*$/, ''),
            bindings: alias ? [{ localName: alias.text, importedName: null }] : [],
          });
        }
      }
      return;
    }
    const module = node.childForFieldName('module_name');
    if (module) {
      // `from X import a, b as c` binds the imported names into this module. `wildcard_import`
      // binds nothing statically. The module node itself is not an imported name.
      const bindings: ParsedImportBinding[] = [];
      for (const child of node.namedChildren) {
        if (sameNode(child, module)) continue;
        if (child.type === 'dotted_name' || child.type === 'identifier') {
          const imported = lastDottedSegment(child.text);
          bindings.push({ localName: imported, importedName: imported });
        } else if (child.type === 'aliased_import') {
          const path = child.childForFieldName('name');
          const alias = child.childForFieldName('alias');
          if (path && alias) {
            bindings.push({
              localName: alias.text,
              importedName: lastDottedSegment(path.text),
            });
          }
        }
      }
      out.push({ source: module.text, ...(bindings.length > 0 ? { bindings } : {}) });
    }
    return;
  }

  if (node.type === 'import_statement') {
    const src = node.childForFieldName('source');
    if (src) {
      const s = src.text.replace(/^['"]|['"]$/g, '');
      const bindings = typescriptImportBindings(node);
      out.push({ source: s, ...(bindings.length > 0 ? { bindings } : {}) });
    }
    return;
  }

  // Issue #5: Java emits `import_declaration` with a `scoped_identifier` child and no
  // `source` field, so before this branch Java contributed no import rows at all. Gated
  // on the language: tree-sitter-scala also emits `import_declaration`, with different
  // children.
  if (langKey === 'java' && node.type === 'import_declaration') {
    // `import com.a.B;` arrives as a `scoped_identifier`, but `import Rooted;` — a type in the
    // default package — is a bare `identifier`. Matching only the dotted form dropped those rows
    // silently, which is how the class map could never see them.
    const scoped = node.namedChildren.find(
      (child) => child.type === 'scoped_identifier' || child.type === 'identifier'
    );
    if (scoped) {
      const wildcard = node.namedChildren.some((child) => child.type === 'asterisk');
      const source = wildcard ? `${scoped.text}.*` : scoped.text;
      // A wildcard introduces no name. Both `import a.b.C;` and `import static a.b.C.member;`
      // introduce their last segment; the import row's resolved target is the proof file.
      const imported = wildcard ? null : lastDottedSegment(scoped.text);
      out.push({
        source,
        isStatic: /^import\s+static\s/.test(node.text),
        ...(imported !== null
          ? { bindings: [{ localName: imported, importedName: imported }] }
          : {}),
      });
    }
    return;
  }

  for (let i = 0; i < node.childCount; i++) {
    const c = node.child(i);
    if (c) collectImports(c, out, langKey);
  }
}

/**
 * TS/JS import aliases. `import * as ns` binds `ns` to the whole module; `import def` binds the
 * default export; `import { a, b as c }` records the exact imported name each local binds, so the
 * resolver can claim `c()` as `exact` to `b` and refuse anything the import did not introduce.
 */
function typescriptImportBindings(node: SyntaxNode): ParsedImportBinding[] {
  const clause = node.namedChildren.find((child) => child.type === 'import_clause');
  if (!clause) return [];
  const bindings: ParsedImportBinding[] = [];
  for (const child of clause.namedChildren) {
    if (child.type === 'namespace_import') {
      const identifier = child.namedChildren.find((c) => c.type === 'identifier');
      if (identifier) bindings.push({ localName: identifier.text, importedName: null });
    } else if (child.type === 'identifier') {
      // A bare identifier in the clause is the default import: `import lib from './lib'`.
      bindings.push({ localName: child.text, importedName: 'default' });
    } else if (child.type === 'named_imports') {
      for (const spec of child.namedChildren) {
        if (spec.type !== 'import_specifier') continue;
        const name = spec.childForFieldName('name');
        // String-named exports (`import { "a-b" as x }`) cannot be a bare identifier.
        if (!name || (name.type !== 'identifier' && name.type !== 'type_identifier')) continue;
        const alias = spec.childForFieldName('alias');
        bindings.push({
          localName: alias ? alias.text : name.text,
          importedName: name.text,
        });
      }
    }
  }
  return bindings;
}

/** Last segment of a dotted name (`pkg.mod` -> `mod`). */
function lastDottedSegment(text: string): string {
  return text.split('.').pop()?.trim() || text;
}

/** Last segment of a Rust `::` path (`a::b::C` -> `C`). */
function lastColonSegment(text: string): string {
  return text.split('::').pop()?.trim() || text;
}

/** Last segment of an import path (`github.com/x/y` -> `y`). */
function lastPathSegment(path: string): string {
  return path.split('/').pop() || path;
}

/**
 * The local names a Go import introduces. Imports bind package qualifiers, never bare names, so
 * `importedName` stays null. `dot` and `_` introduce no usable qualifier.
 */
function goImportBindings(named: SyntaxNode | null, path: string): ParsedImportBinding[] {
  const fallback = lastPathSegment(path);
  if (!named) return [{ localName: fallback, importedName: null }];
  if (named.type === 'package_identifier') {
    return [{ localName: named.text, importedName: null }];
  }
  return [];
}

/**
 * The local names a Rust `use` introduces (schema v12). A use list records one proof per
 * item (`C -> C`, `D as E -> D`); `self` keeps the module as a namespace alias. Nested
 * `scoped_use_list` entries are deliberately skipped: one import row carries one target, so a
 * nested path would need a target this parser cannot know. A wildcard imports no name.
 *
 * A plain path may name a module (`use a::b`) or an item (`use a::b::C`). The build knows the
 * tree and turns the module form's last segment back into a namespace binding (null), so both
 * shapes are recorded here with the last segment as the imported name.
 */
function rustUseBindings(argument: SyntaxNode, source: string): ParsedImportBinding[] {
  if (argument.type === 'use_wildcard') return [];
  if (argument.type === 'scoped_use_list') {
    const path = argument.childForFieldName('path');
    const list = argument.childForFieldName('list');
    const moduleName = path ? lastColonSegment(path.text) : '';
    const bindings: ParsedImportBinding[] = [];
    for (const entry of list?.namedChildren ?? []) {
      if (entry.type === 'identifier') {
        if (entry.text !== '_') {
          bindings.push({ localName: entry.text, importedName: entry.text });
        }
      } else if (entry.type === 'use_as_clause') {
        const innerPath = entry.childForFieldName('path');
        const alias = entry.childForFieldName('alias');
        if (alias && alias.text !== '_' && innerPath) {
          bindings.push({
            localName: alias.text,
            importedName: lastColonSegment(innerPath.text),
          });
        }
      } else if (entry.type === 'self' && moduleName) {
        bindings.push({ localName: moduleName, importedName: null });
      }
      // A nested scoped_use_list or use_wildcard records no proof (one level only).
    }
    return bindings;
  }
  if (argument.type === 'use_as_clause') {
    const innerPath = argument.childForFieldName('path');
    const alias = argument.childForFieldName('alias');
    if (!alias || alias.text === '_') return [];
    return [
      {
        localName: alias.text,
        importedName: innerPath ? lastColonSegment(innerPath.text) : null,
      },
    ];
  }
  const last = lastColonSegment(source);
  return [{ localName: last, importedName: last }];
}

// ---------------------------------------------------------------------------
// Reference occurrence extraction (Task 1.2).

/** Kinds that incremental builds must retain even when their name is filtered out. */
/** Node types that build a value rather than call one. */
const CONSTRUCTION_NODES: ReadonlySet<string> = new Set([
  'new_expression',
  'object_creation_expression',
  'explicit_constructor_invocation',
]);

/**
 * Callee forms with no statically nameable function: `obj[key]()`, `handlers[name]()`,
 * `fns[i]()`. Emitting the index identifier as a call would create a false call edge, so
 * the whole callee is treated as a reference expression.
 */
const NON_NAMEABLE_CALLEE_NODES: ReadonlySet<string> = new Set([
  'subscript_expression',
  'subscript',
  'index_expression',
  'array_access',
  'element_access',
  'element_access_expression',
]);

/** Tag ancestors whose `name` field is the JSX element name. */
const JSX_ELEMENT_NODES: ReadonlySet<string> = new Set([
  'jsx_self_closing_element',
  'jsx_opening_element',
  'jsx_closing_element',
]);

const EXTENDS_NODES: ReadonlySet<string> = new Set(['extends_clause', 'superclass', 'extends_type_clause']);

const IMPLEMENTS_NODES: ReadonlySet<string> = new Set(['implements_clause', 'super_interfaces']);

/** Ancestors that put a name in a type position. */
const TYPE_NODES: ReadonlySet<string> = new Set([
  'type_annotation',
  'type',
  'type_arguments',
  'generic_type',
  'type_parameter',
  'type_list',
  'type_alias_declaration',
]);

/**
 * Import/re-export node types recognised by `collectImports` across the vendored grammars.
 * Occurrences under these subtrees are never references. `export_statement` is handled
 * separately: only the re-export form (one carrying a `source` field) is skipped.
 */
const KNOWN_IMPORT_NODE_TYPES: ReadonlySet<string> = new Set([
  'import_statement',
  'import_from_statement',
  'import_declaration',
  'import_header',
  'use_declaration',
  'preproc_include',
  'using_directive',
  'import_or_export',
  'require_expression',
  'require_once_expression',
  'include_expression',
  'include_once_expression',
]);

const CALLEE_FIELDS = ['function', 'name', 'method', 'field', 'callee'] as const;
const CONSTRUCTED_FIELDS = ['constructor', 'type', 'name', 'class'] as const;

const BINDING_NODE_TYPES: ReadonlySet<string> = new Set([
  'required_parameter',
  'optional_parameter',
  'typed_parameter',
  'typed_default_parameter',
  'default_parameter',
  'formal_parameter',
  'parameter_declaration',
  'parameter',
]);

interface ClassifiedReference {
  kind: ReferenceKind;
  receiver?: string;
}

function sameNode(a: SyntaxNode | null | undefined, b: SyntaxNode | null | undefined): boolean {
  return !!a && !!b && a.startIndex === b.startIndex && a.endIndex === b.endIndex && a.type === b.type;
}

/** Parent wrapper from a carried ancestor chain, avoiding a WASM round-trip. */
function parentOf(node: SyntaxNode, ancestors?: readonly SyntaxNode[]): SyntaxNode | null {
  if (ancestors !== undefined) return ancestors.length > 0 ? ancestors[ancestors.length - 1]! : null;
  return node.parent;
}

function isAncestorOrSelf(
  ancestor: SyntaxNode,
  node: SyntaxNode,
  ancestors?: readonly SyntaxNode[]
): boolean {
  if (ancestors !== undefined) {
    if (sameNode(node, ancestor)) return true;
    for (let index = ancestors.length - 1; index >= 0; index--) {
      if (sameNode(ancestors[index]!, ancestor)) return true;
    }
    return false;
  }
  for (let cur: SyntaxNode | null = node; cur; cur = cur.parent) {
    if (sameNode(cur, ancestor)) return true;
  }
  return false;
}

function fieldChild(node: SyntaxNode, fields: readonly string[]): SyntaxNode | null {
  for (const field of fields) {
    const child = node.childForFieldName(field);
    if (child) return child;
  }
  return null;
}

/** Whether `node` sits inside the callee/constructed-type portion of a call-like node. */
function calleeNode(call: SyntaxNode, fields: readonly string[]): SyntaxNode | null {
  const callee = fieldChild(call, fields);
  if (callee) return callee;
  // Grammar without a useful field: the first non-argument child is the callee
  // (`new Service(...)` -> the constructed type node).
  for (const child of call.namedChildren) {
    if (
      child.type === 'arguments' ||
      child.type === 'argument_list' ||
      child.type === 'type_arguments'
    ) {
      continue;
    }
    return child;
  }
  return null;
}

function isInCallee(
  node: SyntaxNode,
  call: SyntaxNode,
  fields: readonly string[],
  ancestors?: readonly SyntaxNode[]
): boolean {
  const callee = calleeNode(call, fields);
  return callee ? isAncestorOrSelf(callee, node, ancestors) : false;
}

/**
 * The final identifier of a callee/path expression, in document order. `obj.run` -> `run`;
 * `A\B\foo` -> `foo`; `helper` -> `helper`. Only this node is the call/new/jsx occurrence:
 * earlier path identifiers are receiver/namespace references and must not create call
 * edges (no-false-certainty).
 */
function finalReferenceNode(
  root: SyntaxNode,
  referenceTypes: ReadonlySet<string>
): SyntaxNode | null {
  let last: SyntaxNode | null = null;
  const walk = (node: SyntaxNode): void => {
    if (referenceTypes.has(node.type)) last = node;
    for (const child of node.namedChildren) walk(child);
  };
  walk(root);
  return last;
}

/** Text before the final separator of a member/path callee (`obj` in `obj?.run()`). */
function receiverBefore(callee: SyntaxNode | null, node: SyntaxNode): string | undefined {
  if (callee && !sameNode(callee, node) && callee.text.endsWith(node.text)) {
    const prefix = callee.text.slice(0, callee.text.length - node.text.length);
    const receiver = prefix.replace(/(?:\\|::|\?\.|->|\.)+\s*$/, '').trim();
    if (receiver) return receiver;
  }
  return undefined;
}

function extractReceiver(node: SyntaxNode, call: SyntaxNode): string | undefined {
  const callee = calleeNode(call, CALLEE_FIELDS);
  const fromCallee = receiverBefore(callee, node);
  if (fromCallee) return fromCallee;
  // Java's `method_invocation` keeps the receiver in an `object` field instead of inside
  // the callee text (`name` is the bare method name). Go selectors have no `object` field
  // (the callee text covers them), so this is a fallback only.
  const object =
    call.childForFieldName('object') ??
    call.childForFieldName('receiver') ??
    call.childForFieldName('operand');
  if (object && !sameNode(object, node) && (!callee || sameNode(callee, node))) {
    return object.text;
  }
  return undefined;
}

function classifyReference(
  node: SyntaxNode,
  ancestorsFromRoot: readonly SyntaxNode[],
  callTypes: ReadonlySet<string>,
  referenceTypes: ReadonlySet<string>
): ClassifiedReference {
  // `ancestorsFromRoot` is maintained by the DFS below. Walking to the root per
  // identifier was the dominant cost on large, deeply nested files.
  const ancestorAt = (index: number): SyntaxNode | undefined =>
    ancestorsFromRoot[ancestorsFromRoot.length - 1 - index];
  const ancestorDepth = ancestorsFromRoot.length;

  // A JSX element name: `<Service />`. Only the tag's final name identifier is the element
  // name — expressions inside attributes/children and earlier path segments are ordinary
  // references.
  for (let index = 0; index < ancestorDepth; index++) {
    const ancestor = ancestorAt(index)!;
    if (!JSX_ELEMENT_NODES.has(ancestor.type)) continue;
    const name = ancestor.childForFieldName('name');
    if (name && isAncestorOrSelf(name, node)) {
      const finalName = finalReferenceNode(name, referenceTypes);
      return finalName && sameNode(finalName, node)
        ? { kind: 'jsx', receiver: receiverBefore(name, node) }
        : { kind: 'reference' };
    }
  }

  // Nearest call/construction first. Arguments are not callees, so a name passed to
  // `helper(other)` keeps climbing (and ends up a plain reference). Within a callee path,
  // only the FINAL identifier is the call/new: `s` in `s.run()` and `foo` in `foo::bar()`
  // are receiver/namespace references, not calls (no-false-certainty).
  for (let index = 0; index < ancestorDepth; index++) {
    const ancestor = ancestorAt(index)!;
    if (CONSTRUCTION_NODES.has(ancestor.type) && isInCallee(node, ancestor, CONSTRUCTED_FIELDS, ancestorsFromRoot)) {
      const constructed = calleeNode(ancestor, CONSTRUCTED_FIELDS);
      if (constructed && NON_NAMEABLE_CALLEE_NODES.has(constructed.type)) {
        return { kind: 'reference' };
      }
      const finalName = constructed ? finalReferenceNode(constructed, referenceTypes) : null;
      return finalName && sameNode(finalName, node)
        ? { kind: 'new', receiver: receiverBefore(constructed, node) }
        : { kind: 'reference' };
    }
    if (callTypes.has(ancestor.type) && isInCallee(node, ancestor, CALLEE_FIELDS, ancestorsFromRoot)) {
      const callee = calleeNode(ancestor, CALLEE_FIELDS);
      if (!callee || NON_NAMEABLE_CALLEE_NODES.has(callee.type)) {
        // The callee cannot be statically named; its identifiers are receiver/index
        // references, never a call occurrence.
        return { kind: 'reference' };
      }
      const finalName = finalReferenceNode(callee, referenceTypes);
      if (finalName && sameNode(finalName, node)) {
        return { kind: 'call', receiver: extractReceiver(node, ancestor) };
      }
      return { kind: 'reference' };
    }
  }

  // Generic arguments are type occurrences, even inside a heritage clause:
  // `extends Base<T>` gives `Base: extends` but `T: type`, not `T: extends`.
  for (let index = 0; index < ancestorDepth; index++) {
    const type = ancestorAt(index)!.type;
    if (type === 'type_arguments' || type === 'type_parameter') return { kind: 'type' };
  }

  for (let index = 0; index < ancestorDepth; index++) {
    const ancestor = ancestorAt(index)!;
    if (EXTENDS_NODES.has(ancestor.type)) return { kind: 'extends' };
    if (IMPLEMENTS_NODES.has(ancestor.type)) return { kind: 'implements' };
    // Python class bases: `class A(Service):` stores them under `superclasses`.
    if (ancestor.type === 'argument_list' && ancestor.parent?.type === 'class_definition') {
      const superclasses = ancestor.parent.childForFieldName('superclasses');
      if (superclasses && sameNode(superclasses, ancestor)) return { kind: 'extends' };
    }
  }

  if (node.type.endsWith('type_identifier')) return { kind: 'type' };
  for (let index = 0; index < ancestorDepth; index++) {
    if (TYPE_NODES.has(ancestorAt(index)!.type)) return { kind: 'type' };
  }

  return { kind: 'reference' };
}

/** The final segment of a simple, optionally qualified type name (`pkg.Service` -> `Service`,
 *  `crate::Service` -> `Service`). Compound types (unions, intersections, generics, arrays,
 *  functions) are not uniquely identifiable and return undefined, so receiver resolution
 *  leaves them unresolved. Pointer/reference/nullability wrappers used by Go, Rust, C++ and
 *  Kotlin are peeled. */
function normalizeTypeName(text: string): string | undefined {
  let trimmed = text.trim();
  if (/[|<>[\]{},()]/.test(trimmed)) return undefined;
  trimmed = trimmed
    // A TypeScript/Swift annotation node carries its leading colon (`: Service`); the
    // `:\s*` alternative also consumes a Rust leading `::` through its `+` repeat.
    .replace(/^(?::\s*|const\s+|mut\s+|ref\s+|&mut\s+|&\s*|\*\s*)+/, '')
    .replace(/(?:\s*[&*?!])+$/, '')
    .trim();
  if (!/^[A-Za-z_$][\w$]*((?:\.|::)[A-Za-z_$][\w$]*)*$/.test(trimmed)) return undefined;
  return trimmed.split(/\.|::/).pop();
}

function bindingType(binding: SyntaxNode, receiver: string): string | undefined {
  const nameNode =
    binding.childForFieldName('name') ??
    binding.namedChildren.find(
      (c) => (c.type === 'identifier' || c.type === 'simple_identifier') && c.text === receiver
    );
  if (!nameNode || nameNode.text !== receiver) return undefined;
  const typeNode =
    binding.childForFieldName('type') ??
    binding.descendantsOfType('type_annotation')[0] ??
    binding.descendantsOfType('type')[0];
  return typeNode ? normalizeTypeName(typeNode.text) : undefined;
}

/**
 * Per-parse cache for receiver-type lookup. Resolving the type behind `x.foo()` used
 * to rescan the enclosing parameter list and body declarations for every occurrence,
 * which is quadratic on files with many calls. Both maps are keyed by the node span,
 * because tree-sitter hands out fresh wrapper objects for the same node.
 */
interface ReceiverTypeCache {
  params: Map<string, Map<string, string>>;
  bodies: Map<string, Array<{ name: string; type: string; startIndex: number; endIndex: number }>>;
}

const spanKey = (node: SyntaxNode): string => `${node.startIndex}:${node.endIndex}`;

/** Every binding of a parameter list, name -> normalized type, built once. */
function parameterTypes(params: SyntaxNode, cache: ReceiverTypeCache): Map<string, string> {
  const key = spanKey(params);
  const cached = cache.params.get(key);
  if (cached) return cached;
  const types = new Map<string, string>();
  for (const binding of params.namedChildren) {
    if (!BINDING_NODE_TYPES.has(binding.type)) continue;
    const nameNode =
      binding.childForFieldName('name') ??
      binding.namedChildren.find(
        (child) => child.type === 'identifier' || child.type === 'simple_identifier'
      );
    if (!nameNode) continue;
    const typeNode =
      binding.childForFieldName('type') ??
      binding.descendantsOfType('type_annotation')[0] ??
      binding.descendantsOfType('type')[0];
    const type = typeNode ? normalizeTypeName(typeNode.text) : undefined;
    if (type) types.set(nameNode.text, type);
  }
  cache.params.set(key, types);
  return types;
}

function typeFromParameters(
  params: SyntaxNode,
  receiver: string,
  cache: ReceiverTypeCache
): string | undefined {
  return parameterTypes(params, cache).get(receiver);
}

/** Direct statements of a body (Go wraps them in a `statement_list`). */
function bodyStatements(body: SyntaxNode): SyntaxNode[] {
  const list = body.namedChildren.find((c) => c.type === 'statement_list');
  return list ? list.namedChildren : body.namedChildren;
}

interface LocalBinding {
  name: SyntaxNode | null;
  typeText?: string;
}

/** Binding declarations introduced directly by one statement, with their annotation text. */
function localDeclarations(statement: SyntaxNode): LocalBinding[] {
  const out: LocalBinding[] = [];
  const addDeclarators = (container: SyntaxNode, declarationType?: SyntaxNode | null): void => {
    for (const declarator of container.descendantsOfType('variable_declarator')) {
      const typeNode =
        declarator.childForFieldName('type') ??
        declarator.descendantsOfType('type_annotation')[0] ??
        declarationType ??
        undefined;
      out.push({
        name: declarator.childForFieldName('name'),
        typeText: typeNode?.text,
      });
    }
  };

  switch (statement.type) {
    case 'lexical_declaration':
    case 'variable_declaration':
      addDeclarators(statement);
      break;
    case 'local_variable_declaration':
      addDeclarators(statement, statement.childForFieldName('type'));
      break;
    case 'var_declaration':
      // Go: `var x Service`.
      for (const spec of statement.descendantsOfType('var_spec')) {
        out.push({
          name: spec.childForFieldName('name'),
          typeText: spec.childForFieldName('type')?.text,
        });
      }
      break;
    case 'expression_statement': {
      // Python annotates through `s: Service = get()` -> expression_statement > assignment.
      const inner = statement.namedChildren[0];
      if (inner?.type === 'assignment') {
        out.push({
          name: inner.childForFieldName('left'),
          typeText: inner.childForFieldName('type')?.text,
        });
      }
      break;
    }
    case 'assignment':
      out.push({
        name: statement.childForFieldName('left'),
        typeText: statement.childForFieldName('type')?.text,
      });
      break;
    default:
      break;
  }
  return out;
}

/** Every local declaration of a body, built once and then filtered per occurrence. */
function bodyLocalTypes(
  body: SyntaxNode,
  cache: ReceiverTypeCache
): Array<{ name: string; type: string; startIndex: number; endIndex: number }> {
  const key = spanKey(body);
  const cached = cache.bodies.get(key);
  if (cached) return cached;
  const entries: Array<{ name: string; type: string; startIndex: number; endIndex: number }> = [];
  for (const statement of bodyStatements(body)) {
    for (const declaration of localDeclarations(statement)) {
      if (!declaration.name || !declaration.typeText) continue;
      const normalized = normalizeTypeName(declaration.typeText);
      if (!normalized) continue;
      entries.push({
        name: declaration.name.text,
        type: normalized,
        startIndex: statement.startIndex,
        endIndex: statement.endIndex,
      });
    }
  }
  cache.bodies.set(key, entries);
  return entries;
}

/** Local declarations strictly before `beforeIndex`, nearest first. */
function typeFromLocals(
  body: SyntaxNode,
  beforeIndex: number,
  receiver: string,
  cache: ReceiverTypeCache
): string | undefined {
  let best: { startIndex: number; type: string } | undefined;
  for (const declaration of bodyLocalTypes(body, cache)) {
    if (declaration.startIndex >= beforeIndex || declaration.endIndex > beforeIndex) continue;
    if (declaration.name !== receiver) continue;
    if (!best || declaration.startIndex > best.startIndex) {
      best = { startIndex: declaration.startIndex, type: declaration.type };
    }
  }
  return best?.type;
}

/** Declarations whose name identifies the type enclosing a `this`/`self` member access. */
const ENCLOSING_TYPE_NODES: ReadonlySet<string> = new Set([
  'class_declaration',
  'abstract_class_declaration',
  'class',
  'class_definition',
  'class_specifier',
  'struct_specifier',
  'struct_declaration',
  'interface_declaration',
  'record_declaration',
  'enum_declaration',
  'impl_item',
  'trait_item',
]);

/** The name of the nearest enclosing type declaration, for `this`/`self` receivers. */
function enclosingTypeName(node: SyntaxNode): string | undefined {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (!ENCLOSING_TYPE_NODES.has(cur.type)) continue;
    const nameNode = cur.childForFieldName('name') ?? cur.childForFieldName('type');
    const normalized = nameNode ? normalizeTypeName(nameNode.text) : undefined;
    if (normalized) return normalized;
  }
  return undefined;
}

/**
 * Best-effort receiver type: the nearest enclosing declaration's parameter or preceding
 * local annotation for `receiver`. A `this`/`self` receiver with no annotation resolves to
 * the enclosing type declaration's name. TS/JS, Python, Java, Go, Rust and C++ shapes are
 * handled; any other receiver with no type evidence returns undefined rather than guessing.
 */
function findReceiverType(
  node: SyntaxNode,
  receiver: string,
  cache: ReceiverTypeCache,
  ancestors?: readonly SyntaxNode[]
): string | undefined {
  let child: SyntaxNode = node;
  const depth = ancestors?.length ?? 0;
  for (let step = 1; ancestors !== undefined ? step <= depth : node.parent !== null; step++) {
    const cur: SyntaxNode | null =
      ancestors !== undefined
        ? (ancestors[depth - step] ?? null)
        : step === 1
          ? node.parent
          : null;
    if (cur === null) break;
    const params =
      cur.childForFieldName('parameters') ??
      cur.childForFieldName('formal_parameters') ??
      cur.namedChildren.find(
        (c) => c.type === 'formal_parameters' || c.type === 'parameters' || c.type === 'parameter_list'
      );
    if (params) {
      const type = typeFromParameters(params, receiver, cache);
      if (type) return type;
    }
    // Go methods declare their receiver before the body rather than as a parameter.
    const methodReceiver = cur.childForFieldName('receiver');
    if (methodReceiver) {
      const type = typeFromParameters(methodReceiver, receiver, cache);
      if (type) return type;
    }
    const body =
      cur.childForFieldName('body') ??
      cur.namedChildren.find(
        (c) => c.type === 'statement_block' || c.type === 'block' || c.type === 'function_body'
      );
    if (body && isAncestorOrSelf(body, child, ancestors)) {
      // Use the occurrence's own position: `child` has already advanced to `body` and
      // would make the local-declaration window empty.
      const type = typeFromLocals(body, node.startIndex, receiver, cache);
      if (type) return type;
    }
    child = cur;
  }
  // `this`/`self` name the enclosing class even though no declaration annotates them.
  if (receiver === 'this' || receiver === 'self') return enclosingTypeName(node);
  return undefined;
}

/** Python target containers whose identifiers can bind (`for a, b in ...`). */
const PYTHON_TARGET_PATTERNS: ReadonlySet<string> = new Set([
  'pattern_list',
  'tuple',
  'tuple_pattern',
  'list',
  'list_pattern',
]);

/**
 * Python target containers bind only bare names. An attribute (`obj.attr`) or subscript
 * (`data[i]`) target writes through an existing object, so its base and index stay
 * references even when the target is a tuple element or an `as` alias.
 */
function pythonTargetBinds(root: SyntaxNode, node: SyntaxNode): boolean {
  let cur: SyntaxNode | null = node;
  // Node wrappers are not identity-stable across `parent` access, so compare spans.
  while (cur && !sameNode(cur, root)) {
    if (cur.type === 'attribute' || cur.type === 'subscript') return false;
    cur = cur.parent;
  }
  return cur !== null;
}

/**
 * Classify an occurrence inside a destructuring pattern: `true` for a bound name,
 * `false` for ordinary code inside the pattern (a computed key or a default-value
 * expression), `undefined` when no enclosing pattern decides.
 *
 * Only the identifier leaves are bindings. A `pair_pattern`'s non-computed key names
 * a property and is skipped; a `computed_property_name` wraps an expression, so every
 * identifier inside it is a usage. `assignment_pattern`/`object_assignment_pattern`
 * split into a binding left side and an expression right side, which is how a call
 * in `{ x = helper() }` is recovered instead of swallowing the whole subtree.
 */
function patternBinding(
  node: SyntaxNode,
  ancestors?: readonly SyntaxNode[]
): boolean | undefined {
  const chainLength = ancestors?.length ?? 0;
  for (
    let depth = 1;
    depth <= chainLength || (ancestors === undefined && node.parent !== null);
    depth++
  ) {
    const parent: SyntaxNode | null =
      ancestors !== undefined
        ? (ancestors[ancestors.length - depth] ?? null)
        : depth === 1
          ? node.parent
          : null;
    if (parent === null) break;
    const child: SyntaxNode =
      depth === 1 ? node : ancestors !== undefined ? (ancestors[ancestors.length - depth + 1] ?? node) : node;
    switch (parent.type) {
      case 'computed_property_name':
        return false;
      case 'assignment_pattern':
      case 'object_assignment_pattern': {
        const left = parent.childForFieldName('left');
        return left !== null && isAncestorOrSelf(left, node, ancestors);
      }
      case 'pair_pattern': {
        const key = parent.childForFieldName('key');
        if (key && isAncestorOrSelf(key, node, ancestors)) return key.type !== 'computed_property_name';
        return true; // the value side is a nested binding pattern
      }
      case 'rest_pattern':
      case 'list_splat_pattern':
      case 'dictionary_splat_pattern':
        return true;
      case 'field_pattern': {
        // Rust struct patterns: a named field (`Point { y: a }`) names a property and only
        // its value pattern binds; a shorthand field (`Point { x }`) binds `x` itself.
        const name = parent.childForFieldName('name');
        if (name && isAncestorOrSelf(name, node, ancestors)) {
          return node.type === 'shorthand_field_identifier' || node.type === 'field_identifier';
        }
        break;
      }
      case 'object_pattern':
      case 'array_pattern':
        // Direct identifier children are bound names; nested patterns decide their own
        // children above.
        return sameNode(child, node);
      default:
        break;
    }
  }
  return undefined;
}

/**
 * Binding-target rules shared by usage classification (`isBindingName`) and local-binding
 * collection (`isLocalBindingName`). Returns the verdict for a shared case, `undefined`
 * when none applies. Callers check their language-specific extras first.
 *
 * Control-flow targets: JS/TS inline the declaration into the loop node —
 * `for (const x of items)` has no `variable_declarator`, and the grammar exposes the
 * target as the left field. Python binds `for`/comprehension targets, `with ... as`
 * aliases and lambda parameters the same way. Iterables, bodies and default values stay
 * references (a default inside a destructuring target is already classified as ordinary
 * code by `patternBinding`).
 */
function scopedBindingTarget(
  node: SyntaxNode,
  ancestors?: readonly SyntaxNode[]
): boolean | undefined {
  const parent = parentOf(node, ancestors);
  if (!parent) return false;

  // A single-parameter arrow function has no parameter-list wrapper: the grammar exposes
  // the identifier directly as the `parameter` field.
  if (parent.type === 'arrow_function') {
    return sameNode(parent.childForFieldName('parameter'), node);
  }
  if (parent.type === 'catch_clause') {
    return sameNode(parent.childForFieldName('parameter'), node);
  }
  if (parent.type === 'variable_declarator') {
    return sameNode(parent.childForFieldName('name'), node);
  }
  if (parent.type === 'var_spec') {
    // Go groups names before one type/initializer: `var a, b int`, `var r, s = 1, 2`.
    return isLeadingIdentifierOf(node, parent);
  }
  // Go `x := ...` binds the left-hand identifiers, and so does a `for ... range` clause:
  // `for key, val := range xs` declares key/val rather than referencing package functions.
  if (parent.type === 'expression_list') {
    const container =
      ancestors !== undefined
        ? (ancestors[ancestors.length - 2] ?? null)
        : parent.parent;
    return (
      container !== null &&
      (container.type === 'short_var_declaration' || container.type === 'range_clause') &&
      sameNode(container.childForFieldName('left'), parent)
    );
  }

  const controlFlowVerdict = (cur: SyntaxNode): boolean | undefined => {
    if (cur.type === 'for_in_statement') {
      // Only the direct target binds; a member/subscript assignment target's own
      // identifiers and the loop body/iterable stay references.
      if (sameNode(cur.childForFieldName('left'), node)) return true;
      return undefined;
    }
    if (cur.type === 'for_statement' || cur.type === 'for_in_clause') {
      const left = cur.childForFieldName('left');
      if (!left) return undefined;
      if (sameNode(left, node)) return true;
      // Python unpacks tuple/list targets; bare names in them bind, while an
      // attribute/subscript target's identifiers stay references.
      if (PYTHON_TARGET_PATTERNS.has(left.type) && pythonTargetBinds(left, node)) return true;
      return undefined;
    }
    if (cur.type === 'as_pattern_target') return pythonTargetBinds(cur, node);
    // Python `helper, other = obj`, `[helper] = obj`, `(helper) = obj` and the walrus
    // `(helper := x)` all declare. Without this the target was emitted as a reference to
    // the module function of the same name and the next `helper()` resolved EXACT to it.
    if (cur.type === 'assignment' || cur.type === 'named_expression') {
      const left = cur.childForFieldName('left') ?? cur.childForFieldName('name');
      if (!left) return undefined;
      if (sameNode(left, node)) return true;
      if (PYTHON_TARGET_PATTERNS.has(left.type) && pythonTargetBinds(left, node)) return true;
      return undefined;
    }
    return undefined;
  };

  if (ancestors !== undefined) {
    for (let index = ancestors.length - 1; index >= 0; index--) {
      const verdict = controlFlowVerdict(ancestors[index]!);
      if (verdict !== undefined) return verdict;
    }
    return undefined;
  }
  for (let cur: SyntaxNode | null = parent; cur; cur = cur.parent) {
    const verdict = controlFlowVerdict(cur);
    if (verdict !== undefined) return verdict;
  }
  return undefined;
}

/** Parameter binding names, declarations, and destructuring patterns are not usages. */
function isBindingName(node: SyntaxNode, ancestors?: readonly SyntaxNode[]): boolean {
  const pattern = patternBinding(node, ancestors);
  if (pattern !== undefined) return pattern;

  const parent = parentOf(node, ancestors);
  if (!parent) return false;

  // Type-parameter declarations: `function f<T>()`. Uses of `T` elsewhere stay references.
  if (parent.type === 'type_parameter') {
    return node.type === 'type_identifier' || sameNode(parent.childForFieldName('name'), node);
  }

  // Parameter bindings (JS/JSX bare identifiers, Python plain `parameter`, annotated/default
  // forms; Java/Go forms).
  if (
    (parent.type === 'parameters' ||
      parent.type === 'formal_parameters' ||
      parent.type === 'inferred_parameters') &&
    node.type === 'identifier'
  ) {
    return true;
  }
  // Java's bare single-parameter lambda (`helper -> helper()`): no wrapper node, the
  // identifier is the lambda's `parameters` field. Parenthesised forms use
  // `inferred_parameters` and are handled above.
  if (parent.type === 'lambda_expression' && sameNode(parent.childForFieldName('parameters'), node)) {
    return true;
  }
  if (parent.type === 'parameter_declaration' && parent.childForFieldName('declarator') === null) {
    // Go groups names before one type: `a, b int` exposes only `a` through the `name` field.
    return isLeadingIdentifierOf(node, parent);
  }
  if (
    parent.type === 'formal_parameter' ||
    parent.type === 'parameter_declaration' ||
    parent.type === 'parameter' ||
    parent.type === 'default_parameter' ||
    parent.type === 'typed_default_parameter'
  ) {
    return sameNode(parent.childForFieldName('name'), node);
  }
  if (parent.type === 'typed_parameter') {
    // Python wraps the annotated type in a `type` node, so a direct identifier child is
    // the parameter name.
    return node.type === 'identifier' && parent.namedChildren.some((c) => sameNode(c, node));
  }
  if (parent.type === 'required_parameter' || parent.type === 'optional_parameter') {
    return node.type === 'identifier' && parent.namedChildren.some((c) => sameNode(c, node));
  }
  if (parent.type === 'lambda_parameters') return node.type === 'identifier';

  // Go/Rust declarations: struct/interface member and enum-variant names are names,
  // not usages. Go groups names without a `name` field (`A, B string` has one
  // `field_identifier` per name); Rust's `name` field is also a direct field_identifier
  // child. Any other direct child (an embedded Go type, a Rust type) stays a reference.
  if (parent.type === 'field_declaration') {
    return parent.namedChildren.some((c) => c.type === 'field_identifier' && sameNode(c, node));
  }
  if (parent.type === 'method_elem' || parent.type === 'enum_variant') {
    return sameNode(parent.childForFieldName('name'), node);
  }

  // Python annotated assignment (`s: Service = ...`) is a declaration.
  if (parent.type === 'assignment') {
    return (
      sameNode(parent.childForFieldName('left'), node) &&
      parent.childForFieldName('type') !== null
    );
  }

  // Member/property declarations: object keys, interface/class members, enum members, JSX
  // attribute names. Object-literal methods are deliberately not symbols (no phantom
  // method), so the position-based symbol check cannot catch their names.
  if (parent.type === 'pair') return sameNode(parent.childForFieldName('key'), node);
  if (
    parent.type === 'property_signature' ||
    parent.type === 'method_signature' ||
    parent.type === 'abstract_method_signature' ||
    parent.type === 'enum_assignment'
  ) {
    return sameNode(parent.childForFieldName('name'), node);
  }
  if (parent.type === 'jsx_attribute') return node.type === 'property_identifier';
  if (
    parent.type === 'public_field_definition' ||
    parent.type === 'field_definition' ||
    parent.type === 'method_definition' ||
    parent.type === 'enum_body'
  ) {
    return node.type === 'property_identifier';
  }
  if (parent.type === 'enum_constant') return sameNode(parent.childForFieldName('name'), node);
  return scopedBindingTarget(node, ancestors) ?? false;
}

// ---------------------------------------------------------------------------
// Parameter/local binding collection (schema v9). A binding name shadows a
// same-named function for every reference inside its owning symbol, so the
// resolver must know which names are bound where.

/** Node types that can carry an identifier's text as a bound name. */
const BINDING_NAME_NODE_TYPES: ReadonlySet<string> = new Set([
  'identifier',
  'simple_identifier',
  // `{ a }` in a TS/JS binding pattern.
  'shorthand_property_identifier_pattern',
  // `Point { x }` in a Rust struct pattern.
  'shorthand_field_identifier',
]);

/** Parameter lists whose direct identifier children are the bound names. */
const DIRECT_PARAMETER_LISTS: ReadonlySet<string> = new Set([
  'parameters',
  'formal_parameters', // JS/JSX function and parenthesized arrow parameters
  'method_parameters', // Ruby
  'block_parameters', // Ruby `|x|`
  'lambda_parameters',
  'closure_parameters', // Rust untyped `|x|` parameters; typed ones use `parameter`
  'inferred_parameters', // Java lambda `(x) -> x` (no declared types)
]);

/** Parameter-like nodes whose `name`/`pattern`/`declarator` field holds the binding. */
const PARAMETER_BINDING_NODE_TYPES: ReadonlySet<string> = new Set([
  'required_parameter',
  'optional_parameter',
  'typed_parameter',
  'typed_default_parameter',
  'default_parameter',
  'formal_parameter',
  'parameter_declaration',
  'parameter',
  'variadic_parameter',
  'variadic_parameter_declaration',
  'spread_parameter',
  'catch_formal_parameter',
  'inferred_parameter',
  'lambda_parameter',
  // Ruby keyword/splat/block parameters.
  'splat_parameter',
  'hash_splat_parameter',
  'block_parameter',
  'keyword_parameter',
]);

/** Rust nodes whose `pattern` field binds names (for/if-let/match/let). */
const RUST_PATTERN_NODE_TYPES: ReadonlySet<string> = new Set([
  'for_expression',
  'let_condition',
  'match_arm',
  'let_declaration',
]);

/** Whether `node` is the bound name (or the bound name inside a pattern) of `target`. */
function isWithinBindingTarget(target: SyntaxNode, node: SyntaxNode): boolean {
  if (!isAncestorOrSelf(target, node)) return false;
  if (sameNode(target, node)) return true;
  const pattern = patternBinding(node);
  if (pattern !== undefined) return pattern;
  // Declarator wrappers (C pointers/arrays) and type wrappers leave the bare
  // identifier as the bound name.
  return node.type === 'identifier' || node.type === 'simple_identifier';
}

/** Whether `node` is one of the consecutive leading identifiers of a grouped name list. */
function isLeadingIdentifierOf(node: SyntaxNode, parent: SyntaxNode): boolean {
  if (node.type !== 'identifier') return false;
  for (const child of parent.namedChildren) {
    if (sameNode(child, node)) return true;
    // The first non-identifier child is the type/initializer; names end there.
    if (child.type !== 'identifier') return false;
  }
  return false;
}

/** The bound name of a parameter node, across the vendored grammars. */
function isParameterBinding(node: SyntaxNode, parent: SyntaxNode): boolean {
  // Go groups names before one type: `a, b int` has a `name` field for only `a`.
  if (
    parent.type === 'parameter_declaration' &&
    parent.childForFieldName('declarator') === null
  ) {
    return isLeadingIdentifierOf(node, parent);
  }
  // C# type-only parameters (`abstract int F(MyType);`) expose the type as `name`.
  // They bind nothing; a real parameter always carries a `type` field.
  if (parent.type === 'parameter') {
    const nameField = parent.childForFieldName('name');
    if (
      nameField &&
      parent.childForFieldName('type') === null &&
      parent.childForFieldName('pattern') === null
    ) {
      return false;
    }
  }
  const target =
    parent.childForFieldName('name') ??
    parent.childForFieldName('pattern') ??
    parent.childForFieldName('declarator');
  if (target) return isWithinBindingTarget(target, node);
  // Python/Kotlin annotated parameters keep the name as a direct named child.
  return (
    (node.type === 'identifier' || node.type === 'simple_identifier') &&
    parent.namedChildren.some((child) => sameNode(child, node))
  );
}

/**
 * The nearest Rust pattern owner decides whether `node` is a binding, but only while the
 * occurrence sits inside that owner's pattern subtree. Everywhere else — a nested `fn`
 * parameter in a `for`/`match`/`let` body, a closure parameter in a `let` initializer,
 * or a Scala `val` inside a `for` (whose `for_expression` has no `pattern` field) — the
 * walk continues so the general parameter/declaration rules can bind the name.
 */
function rustPatternBinding(
  node: SyntaxNode,
  ancestors?: readonly SyntaxNode[]
): boolean | undefined {
  if (ancestors !== undefined) {
    for (let index = ancestors.length - 1; index >= 0; index--) {
      const cur = ancestors[index]!;
      if (!RUST_PATTERN_NODE_TYPES.has(cur.type)) continue;
      const pattern = cur.childForFieldName('pattern');
      if (!pattern || !isAncestorOrSelf(pattern, node, ancestors)) continue;
      return isWithinBindingTarget(pattern, node);
    }
    return undefined;
  }
  for (let cur: SyntaxNode | null = node.parent; cur; cur = cur.parent) {
    if (!RUST_PATTERN_NODE_TYPES.has(cur.type)) continue;
    const pattern = cur.childForFieldName('pattern');
    if (!pattern || !isAncestorOrSelf(pattern, node)) continue;
    return isWithinBindingTarget(pattern, node);
  }
  return undefined;
}

/**
 * Whether an identifier occurrence binds a name in the enclosing symbol's scope:
 * parameters, local declarations, and control-flow targets (`for`, `catch`,
 * `with ... as`). Declaration positions that are not local scopes (fields,
 * object keys, type parameters, member names) are excluded.
 */
function isLocalBindingName(node: SyntaxNode, ancestors?: readonly SyntaxNode[]): boolean {
  if (!BINDING_NAME_NODE_TYPES.has(node.type)) return false;

  const pattern = patternBinding(node, ancestors);
  if (pattern !== undefined) return pattern;

  const rustPattern = rustPatternBinding(node, ancestors);
  if (rustPattern !== undefined) {
    // In a Rust pattern an uppercase identifier is a constant/unit variant, not a binding.
    return rustPattern && !/^[A-Z]/.test(node.text);
  }

  const parent = parentOf(node, ancestors);
  if (!parent) return false;

  // Python/Ruby/JS bare parameter lists hold identifier children directly.
  if (DIRECT_PARAMETER_LISTS.has(parent.type)) return true;
  // Java's bare single-parameter lambda carries the identifier directly as `parameters`.
  if (parent.type === 'lambda_expression' && sameNode(parent.childForFieldName('parameters'), node)) {
    return true;
  }
  if (PARAMETER_BINDING_NODE_TYPES.has(parent.type)) return isParameterBinding(node, parent);

  // C/C++ locals: `int helper = 1;` and `int a, b;`.
  if (parent.type === 'init_declarator') {
    const target = parent.childForFieldName('declarator');
    return target ? isWithinBindingTarget(target, node) : false;
  }
  if (parent.type === 'declaration') {
    return (
      node.type === 'identifier' && parent.namedChildren.some((child) => sameNode(child, node))
    );
  }
  // Kotlin `val`/`var` declarations, including destructured `val (a, b)`.
  if (parent.type === 'variable_declaration') {
    return parent.namedChildren.some((child) => sameNode(child, node));
  }
  // Scala `val`/`var` patterns.
  if (parent.type === 'val_definition' || parent.type === 'var_definition') {
    const target = parent.childForFieldName('pattern');
    return target ? isWithinBindingTarget(target, node) : false;
  }
  // Python `helper = ...` (annotated or plain) declares a local, and so does an
  // unpacking target: `helper, other = obj`, `[helper] = obj`, `(helper) = obj`.
  if (parent.type === 'assignment') {
    const left = parent.childForFieldName('left');
    if (!left) return false;
    if (sameNode(left, node)) return node.type === 'identifier';
    return PYTHON_TARGET_PATTERNS.has(left.type) && pythonTargetBinds(left, node);
  }
  if (PYTHON_TARGET_PATTERNS.has(parent.type)) {
    // `parentOf(parent, ancestors)` would return `parent` itself: the carried chain ends at
    // the node's parent. The assignment is the entry before it.
    const grammarParent =
      ancestors !== undefined ? (ancestors[ancestors.length - 2] ?? null) : parent.parent;
    const left = grammarParent?.childForFieldName('left') ?? null;
    return left !== null && sameNode(left, parent) && pythonTargetBinds(parent, node);
  }
  // Python walrus `(helper := ...)`: the `name` field is a binding, not a use.
  if (parent.type === 'named_expression') {
    return sameNode(parent.childForFieldName('name'), node);
  }
  return scopedBindingTarget(node, ancestors) ?? false;
}

/** Python targets in a comprehension bind inside the comprehension node, not the block. */
const COMPREHENSION_NODES: ReadonlySet<string> = new Set([
  'list_comprehension',
  'set_comprehension',
  'dictionary_comprehension',
  'generator_expression',
]);

/** The nearest ancestor whose type is in `types`, or null. `parent` wrappers are not identity
 *  stable, so callers must compare with `sameNode` when they need a specific node. */
function nearestAncestorOfType(node: SyntaxNode, types: ReadonlySet<string>): SyntaxNode | null {
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (types.has(cur.type)) return cur;
  }
  return null;
}

/** The nearest ancestor the language maps to a class (Python `class_definition`, Ruby
 *  `class`/`module`), or null. */
function nearestClassAncestor(
  node: SyntaxNode,
  config: LanguageConfig | undefined
): SyntaxNode | null {
  if (!config) return null;
  for (let cur = node.parent; cur; cur = cur.parent) {
    if (config.nodeMap[cur.type] === 'class') return cur;
  }
  return null;
}

/** Whether the binding identifier sits in the parameter area of `fnScope` rather than its body. */
function isParameterOccurrence(node: SyntaxNode, fnScope: SyntaxNode): boolean {
  for (let cur = node.parent; cur && !sameNode(cur, fnScope); cur = cur.parent) {
    if (DIRECT_PARAMETER_LISTS.has(cur.type)) return true;
    if (PARAMETER_BINDING_NODE_TYPES.has(cur.type)) return true;
    if (cur.type === 'arrow_function') {
      return sameNode(cur.childForFieldName('parameter'), node);
    }
  }
  return false;
}

/**
 * The lexical scope a binding lives in (schema v12):
 * - a parameter binds for the nearest function-like node;
 * - a Python comprehension target binds for the comprehension node;
 * - Python and Ruby locals are function-scoped, but Ruby block parameters bind for the
 *   block (the nearest function-like node); a module-scope local covers the file;
 * - JS/TS `var` binds for the nearest function-like node, even across blocks;
 * - every other local/const/let/catch/for binding binds for the nearest block-like (or
 *   function-like) node.
 * No scope node found falls back to the owner symbol span, then the whole file.
 */
function bindingScope(
  node: SyntaxNode,
  root: SyntaxNode,
  owner: ParsedSymbol | undefined,
  config: LanguageConfig | undefined,
  langKey: string,
  functionTypes: ReadonlySet<string>,
  blockTypes: ReadonlySet<string>
): Pick<
  ParsedBinding,
  'scopeStartLine' | 'scopeStartCol' | 'scopeEndLine' | 'scopeEndCol'
> & { lexical: boolean } {
  const fileScope = () => ({
    scopeStartLine: root.startPosition.row,
    scopeStartCol: root.startPosition.column,
    scopeEndLine: root.endPosition.row,
    scopeEndCol: root.endPosition.column,
    lexical: false,
  });

  let scope: SyntaxNode | null = null;
  const fnScope = nearestAncestorOfType(node, functionTypes);
  if (fnScope && isParameterOccurrence(node, fnScope)) {
    scope = fnScope;
  } else if (langKey === 'python') {
    // A comprehension target binds inside the comprehension; every other Python local is
    // function-scoped (an assignment in an `if`/`with` suite outlives the suite). A class
    // attribute belongs to the class body, not the module.
    scope = nearestAncestorOfType(node, COMPREHENSION_NODES);
    if (!scope) {
      scope = fnScope ?? nearestClassAncestor(node, config);
      if (!scope) return fileScope();
    }
  } else if (langKey === 'ruby') {
    // Ruby locals are method-scoped; block parameters keep the nearest block. A class/module
    // body attribute belongs to that body; a module-level local covers the file.
    scope = fnScope ?? nearestClassAncestor(node, config);
    if (!scope) return fileScope();
  }
  if (!scope && isVarBinding(node, fnScope, blockTypes, langKey)) {
    scope = fnScope;
  }
  if (!scope) scope = nearestAncestorOfType(node, blockTypes) ?? fnScope;

  if (scope) {
    return {
      scopeStartLine: scope.startPosition.row,
      scopeStartCol: scope.startPosition.column,
      scopeEndLine: scope.endPosition.row,
      scopeEndCol: scope.endPosition.column,
      lexical: true,
    };
  }
  return {
    scopeStartLine: owner?.startLine ?? root.startPosition.row,
    scopeStartCol: owner?.startCol ?? root.startPosition.column,
    scopeEndLine: owner?.endLine ?? root.endPosition.row,
    scopeEndCol: owner?.endCol ?? root.endPosition.column,
    lexical: false,
  };
}

/** JS/TS `var` escapes the block: it binds for the function body. Other languages' val/var
 *  forms keep block scoping, so the check is gated on the language. */
function isVarBinding(
  node: SyntaxNode,
  fnScope: SyntaxNode | null,
  blockTypes: ReadonlySet<string>,
  langKey: string
): boolean {
  if (langKey !== 'typescript' && langKey !== 'javascript') return false;
  if (!fnScope) return false;
  for (let cur = node.parent; cur && !sameNode(cur, fnScope); cur = cur.parent) {
    if (cur.type === 'variable_declaration') return true;
    if (blockTypes.has(cur.type)) return false;
  }
  return false;
}

/**
 * Collect every parameter/local binding, owned by its innermost enclosing symbol.
 * Returns whether the per-file `max` cap was reached; traversal stops there, mirroring
 * the reference extractor's cap.
 */
function collectBindings(
  root: SyntaxNode,
  symbols: readonly ParsedSymbol[],
  out: ParsedBinding[],
  max: number,
  config: LanguageConfig | undefined,
  langKey: string
): boolean {
  const byLine = buildSpanLineIndex(symbols);
  const functionTypes = new Set(config?.functionScopeNodes ?? DEFAULT_FUNCTION_SCOPE_NODES);
  const blockTypes = new Set([
    ...(config?.blockScopeNodes ?? DEFAULT_BLOCK_SCOPE_NODES),
    ...functionTypes,
  ]);
  // A module-scope declaration's own name is not a shadow: it IS the symbol a same-file
  // reference resolves to. Recording it with a file-wide scope would mark every use unresolved.
  const declarationNames = new Set(symbols.map((symbol) => `${symbol.nameLine - 1}:${symbol.nameStartCol}`));
  const seen = new Set<string>();
  let truncated = false;
  const visit = (node: SyntaxNode, ancestors: SyntaxNode[]): boolean => {
    // `_` is a discard (Go), never a name a call can refer to. The cheap type gate
    // runs first: `.text` marshals the node's source out of WASM, and reading it for
    // every node in the tree made large files quadratic in their own size.
    if (isLocalBindingName(node, ancestors) && node.text !== '_') {
      // Exclude the declaration's own symbol: a local `const helper` belongs to its
      // enclosing function, not to the `helper` const row itself.
      const row = node.startPosition.row;
      const col = node.startPosition.column;
      const enclosing = innermostContaining(
        byLine,
        { line: row + 1, col },
        (candidate) => candidate.nameLine === row + 1 && candidate.nameStartCol === col
      );
      const symbolIndex = enclosing ? enclosing.index : -1;
      // A binding outside every symbol (a top-level callback parameter) is still recorded;
      // its lexical scope is what keeps it from shadowing the rest of the file.
      const owner = symbolIndex >= 0 ? symbols[symbolIndex] : undefined;
      const scope = bindingScope(
        node,
        root,
        owner,
        config,
        langKey,
        functionTypes,
        blockTypes
      );
      const isOwnModuleDeclaration =
        symbolIndex < 0 &&
        !scope.lexical &&
        declarationNames.has(`${node.startPosition.row}:${node.startPosition.column}`);
      if (!isOwnModuleDeclaration) {
        const key = `${symbolIndex}:${node.text}:${node.startPosition.row}:${node.startPosition.column}`;
        if (!seen.has(key)) {
          if (out.length >= max) {
            truncated = true;
            return false;
          }
          seen.add(key);
          const { lexical: _lexical, ...span } = scope;
          out.push({
            name: node.text,
            startLine: node.startPosition.row,
            startCol: node.startPosition.column,
            endLine: node.endPosition.row,
            endCol: node.endPosition.column,
            ...span,
            symbolIndex,
          });
        }
      }
    }
    ancestors.push(node);
    for (const child of node.namedChildren) {
      if (!visit(child, ancestors)) {
        ancestors.pop();
        return false;
      }
    }
    ancestors.pop();
    return true;
  };
  visit(root, []);
  return truncated;
}

/**
 * Elixir's `defmodule`/`def`/`defp`/`defmacro` keywords are the `target` of a `call`
 * node. They declare a symbol rather than name a callable, so they are never references.
 */
function isDeclarationKeywordTarget(node: SyntaxNode, langKey: string): boolean {
  if (langKey !== 'elixir') return false;
  const parent = node.parent;
  return (
    parent !== null &&
    parent.type === 'call' &&
    sameNode(parent.childForFieldName('target'), node) &&
    ELIXIR_DEFINITION_KEYWORDS.has(node.text)
  );
}

/**
 * Walk the tree once, emitting identifier occurrences. Returns whether the occurrence cap
 * was hit (`referencesTruncated`).
 */
function collectReferences(
  root: SyntaxNode,
  out: ParsedReference[],
  symbols: ParsedSymbol[],
  config: LanguageConfig,
  langKey: string,
  opts: ParseOptions
): boolean {
  const referenceTypes = new Set(config.referenceNodes ?? ['identifier']);
  const callTypes = new Set<string>(config.callNodes ?? COMMON_CALL_NODES);
  const importTypes = new Set<string>([
    ...(config.importNodes ?? []),
    ...KNOWN_IMPORT_NODE_TYPES,
  ]);
  // Declaration names are skipped by exact source position, matching the span recorded on
  // the symbol by Task 1.1. Internal containers (Rust `impl`) are exceptions: the name of
  // the implemented type is a real reference to the type, not a declaration occurrence.
  const declarationNames = new Set(
    symbols
      .filter((s) => !INTERNAL_SYMBOL_KINDS.has(s.kind))
      .map((s) => `${s.nameLine}:${s.nameStartCol}`)
  );
  const max = opts.maxReferences ?? 20_000;
  const receiverCache: ReceiverTypeCache = { params: new Map(), bodies: new Map() };
  const seen = new Set<string>();
  let truncated = false;

  const visit = (node: SyntaxNode, ancestors: SyntaxNode[]): boolean => {
    // Skip the whole import/re-export subtree.
    if (importTypes.has(node.type)) return true;
    if (node.type === 'export_statement' && node.childForFieldName('source')) return true;

    if (referenceTypes.has(node.type)) {
      const position = `${node.startPosition.row + 1}:${node.startPosition.column}`;
      if (
        !declarationNames.has(position) &&
        !isBindingName(node, ancestors) &&
        !isDeclarationKeywordTarget(node, langKey)
      ) {
        const classified = classifyReference(node, ancestors, callTypes, referenceTypes);
        const keepRegardless = CALL_REFERENCE_KINDS.includes(classified.kind);
        const text = node.text;
        const filtered =
          opts.nameFilter !== undefined &&
          !keepRegardless &&
          !opts.nameFilter.has(text);
        if (!filtered) {
          const dedupeKey = `${position}:${text}`;
          if (!seen.has(dedupeKey)) {
            if (out.length >= max) {
              truncated = true;
              return false;
            }
            const reference: ParsedReference = {
              name: text,
              kind: classified.kind,
              startLine: node.startPosition.row + 1,
              startCol: node.startPosition.column,
              endLine: node.endPosition.row + 1,
              endCol: node.endPosition.column,
            };
            if (classified.receiver) {
              reference.receiver = classified.receiver;
              const receiverType = findReceiverType(
                node,
                classified.receiver,
                receiverCache,
                ancestors
              );
              if (receiverType) reference.receiverType = receiverType;
            }
            seen.add(dedupeKey);
            out.push(reference);
          }
        }
      }
    }

    ancestors.push(node);
    for (let i = 0; i < node.childCount; i++) {
      const child = node.child(i);
      if (child && !visit(child, ancestors)) {
        ancestors.pop();
        return false;
      }
    }
    ancestors.pop();
    return true;
  };

  visit(root, []);
  return truncated;
}
