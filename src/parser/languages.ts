export type NormalizedKind =
  | 'class'
  | 'method'
  | 'function'
  | 'interface'
  | 'type'
  | 'enum'
  | 'const'
  /** Rust `impl` block: a member container, but not a type a receiver can name. */
  | 'impl'
  | 'unknown';

/**
 * Node types that denote a call or construction across the vendored grammars. Used when a
 * language config has no `callNodes` (Task 1.2); the callee subtree test is the same.
 */
export const COMMON_CALL_NODES: readonly string[] = [
  'call_expression',
  'call',
  'function_call',
  'function_call_expression',
  'method_invocation',
  'invocation_expression',
  'object_creation_expression',
  'new_expression',
  'explicit_constructor_invocation',
  'member_call_expression',
  'scoped_call_expression',
];

export interface LanguageConfig {
  wasmFile: string;
  extensions: string[];
  nodeMap: Record<string, NormalizedKind>;
  nameFields: string[];
  /**
   * True for languages without an `export` keyword (issue #13): their members are
   * importable by default, so a symbol is exported unless a `private` modifier says
   * otherwise. JS/TS keep using `export_statement`, exactly as before.
   */
  exportedByDefault?: boolean;
  /**
   * The keyword that marks the EXPORTED side, for languages where visibility is opt-in. Rust's
   * `pub` is the inverse of Java's `private`: there, no modifier means public; here it means
   * private.
   */
  exportedByVisibility?: string;
  /** Languages where a capitalised name is the exported one (Go). */
  exportedByCapitalisation?: boolean;
  /** Languages where a name prefix hides a symbol (Dart's `_` is library-private). */
  hiddenByPrefix?: string;
  /**
   * Node types whose callee subtree denotes a call or construction (Task 1.2). When absent,
   * reference extraction falls back to `COMMON_CALL_NODES`.
   */
  callNodes?: string[];
  /**
   * Node types that can hold a reference to another symbol (Task 1.2). When absent, reference
   * extraction falls back to `['identifier']`.
   */
  referenceNodes?: string[];
  /**
   * Node types that introduce imports (Task 1.2); occurrences under them are never references.
   */
  importNodes?: string[];
}

export const LANGUAGE_CONFIGS: Record<string, LanguageConfig> = {
  typescript: {
    wasmFile: 'tree-sitter-typescript.wasm',
    extensions: ['.ts', '.tsx', '.mts', '.cts'],
    nodeMap: {
      'class_declaration': 'class',
      // Abstract classes declare a type whose methods are still real symbols.
      'abstract_class_declaration': 'class',
      'function_declaration': 'method',
      // Methods, including constructors, are `method_definition` in the TS grammar.
      'method_definition': 'method',
      'interface_declaration': 'interface',
      'type_alias_declaration': 'type',
      'enum_declaration': 'enum',
    },
    nameFields: ['name'],
    callNodes: ['call_expression', 'new_expression'],
    referenceNodes: ['identifier', 'type_identifier', 'property_identifier', 'shorthand_property_identifier'],
    importNodes: ['import_statement'],
  },
  javascript: {
    wasmFile: 'tree-sitter-javascript.wasm',
    extensions: ['.js', '.jsx', '.mjs', '.cjs'],
    nodeMap: {
      'class_declaration': 'class',
      'function_declaration': 'method',
      // Methods, including constructors, are `method_definition` in the JS grammar too.
      'method_definition': 'method',
    },
    nameFields: ['name'],
    callNodes: ['call_expression', 'new_expression'],
    referenceNodes: ['identifier', 'property_identifier', 'shorthand_property_identifier'],
    importNodes: ['import_statement'],
  },
  python: {
    wasmFile: 'tree-sitter-python.wasm',
    extensions: ['.py'],
    nodeMap: {
      'class_definition': 'class',
      'function_definition': 'method',
    },
    nameFields: ['name'],
    callNodes: ['call'],
    referenceNodes: ['identifier'],
    importNodes: ['import_statement', 'import_from_statement'],
    // Issue #20: Python has no visibility keyword, so anything defined at module level is
    // importable. Without this every Python symbol was `exported = 0`.
    exportedByDefault: true,
  },
  java: {
    wasmFile: 'tree-sitter-java.wasm',
    extensions: ['.java'],
    exportedByDefault: true,
    nodeMap: {
      'class_declaration': 'class',
      // DI-02: records are the modern-Java domain-type idiom — capture them
      // as class symbols alongside class_declaration. Enums are the same
      // nodeMap gap in the same language.
      'record_declaration': 'class',
      'enum_declaration': 'enum',
      'method_declaration': 'method',
      'interface_declaration': 'interface',
    },
    nameFields: ['name'],
    callNodes: ['method_invocation', 'object_creation_expression', 'explicit_constructor_invocation'],
    referenceNodes: ['identifier', 'type_identifier'],
    importNodes: ['import_declaration'],
  },
  cpp: {
    // C has no visibility keyword, but `static` makes a symbol file-local; the storage
    // specifier is read in isExportedByDefault.
    exportedByDefault: true,
    wasmFile: 'tree-sitter-cpp.wasm',
    extensions: ['.cpp', '.hpp', '.cc', '.cxx'],
    nodeMap: {
      'class_specifier': 'class',
      'function_definition': 'method',
    },
    nameFields: ['declarator', 'name'],
    callNodes: ['call_expression', 'new_expression'],
    referenceNodes: ['identifier', 'type_identifier', 'field_identifier', 'namespace_identifier'],
    importNodes: ['preproc_include'],
  },
  go: {
    // A Go export is a capitalised name.
    exportedByCapitalisation: true,
    wasmFile: 'tree-sitter-go.wasm',
    extensions: ['.go'],
    nodeMap: {
      // A `type_declaration` is only a wrapper (`type (...)`); the named spec inside it is
      // the declaration. Mapping the wrapper produced no symbol at all, because it has no
      // name field of its own.
      'type_spec': 'type',
      'type_alias': 'type',
      // A package-level function is not a receiver method. Keeping the kinds distinct is
      // what lets receiver resolution refuse a same-named free function (Important 2).
      'function_declaration': 'function',
      // Methods with a receiver (`func (t T) M()`) are `method_declaration`.
      'method_declaration': 'method',
    },
    nameFields: ['name'],
    callNodes: ['call_expression'],
    // `field_identifier` covers selectors (`x.M`) and method-declaration names.
    referenceNodes: ['identifier', 'type_identifier', 'field_identifier'],
    importNodes: ['import_declaration'],
  },
  rust: {
    // `pub` marks the exported side; see exportedByVisibility. `pub(crate)` counts as importable
    // too — the graph is read inside one repository, which is exactly the crate's own scope.
    exportedByVisibility: 'pub',
    wasmFile: 'tree-sitter-rust.wasm',
    extensions: ['.rs'],
    nodeMap: {
      'struct_item': 'class',
      'enum_item': 'enum',
      'function_item': 'method',
      // Methods live inside the impl block, not inside the struct's span. Keeping
      // `impl` as its own member container lets a free call skip them while
      // leaving `impl` out of receiver-type lookup (it is not a type).
      'impl_item': 'impl',
    },
    nameFields: ['name'],
    callNodes: ['call_expression', 'macro_invocation'],
    // `scoped_identifier` is a composite wrapper: its inner identifiers already cover
    // `foo::bar`, so listing it here would emit the full path as a duplicate reference.
    referenceNodes: ['identifier', 'type_identifier', 'field_identifier'],
    importNodes: ['use_declaration'],
  },
  c: {
    // C has no visibility keyword, but `static` makes a symbol file-local; the storage
    // specifier is read in isExportedByDefault.
    exportedByDefault: true,
    wasmFile: 'tree-sitter-c.wasm',
    extensions: ['.c', '.h'],
    nodeMap: {
      'function_definition': 'method',
    },
    nameFields: ['declarator', 'name'],
    callNodes: ['call_expression'],
    referenceNodes: ['identifier', 'type_identifier', 'field_identifier'],
    importNodes: ['preproc_include'],
  },
  php: {
    // A member is importable unless the language marks it private.
    exportedByDefault: true,
    wasmFile: 'tree-sitter-php.wasm',
    extensions: ['.php'],
    nodeMap: {
      'class_declaration': 'class',
      'function_definition': 'method',
      'interface_declaration': 'interface',
      'enum_declaration': 'enum',
    },
    nameFields: ['name'],
    callNodes: [
      'function_call_expression',
      'member_call_expression',
      'scoped_call_expression',
      'object_creation_expression',
    ],
    referenceNodes: ['name'],
    importNodes: [
      'require_expression',
      'require_once_expression',
      'include_expression',
      'include_once_expression',
    ],
  },
  ruby: {
    // No visibility keyword: a method is public unless `private` is CALLED, which is a statement,
    // not a modifier.
    exportedByDefault: true,
    wasmFile: 'tree-sitter-ruby.wasm',
    extensions: ['.rb'],
    nodeMap: {
      'class': 'class',
      'method': 'method',
      'module': 'class',
    },
    nameFields: ['name'],
    callNodes: ['call'],
    referenceNodes: ['identifier', 'constant'],
    // Ruby has no import node type: `require`/`require_relative` are ordinary calls, handled
    // by the import collector directly.
  },
  c_sharp: {
    wasmFile: 'tree-sitter-c_sharp.wasm',
    extensions: ['.cs'],
    nodeMap: {
      'class_declaration': 'class',
      'method_declaration': 'method',
      'interface_declaration': 'interface',
      'enum_declaration': 'enum',
    },
    nameFields: ['name'],
    callNodes: ['invocation_expression', 'object_creation_expression'],
    referenceNodes: ['identifier'],
    importNodes: ['using_directive'],
  },
  swift: {
    // A member is importable unless the language marks it private.
    exportedByDefault: true,
    wasmFile: 'tree-sitter-swift.wasm',
    extensions: ['.swift'],
    nodeMap: {
      'class_declaration': 'class',
      'function_declaration': 'method',
      'struct_declaration': 'class',
      'enum_declaration': 'enum',
    },
    nameFields: ['name'],
    callNodes: ['call_expression'],
    referenceNodes: ['simple_identifier'],
    importNodes: ['import_declaration'],
  },
  kotlin: {
    // A member is importable unless it is private, as in Java.
    exportedByDefault: true,
    wasmFile: 'tree-sitter-kotlin.wasm',
    extensions: ['.kt', '.kts'],
    nodeMap: {
      'class_declaration': 'class',
      'function_declaration': 'method',
      'interface_declaration': 'interface',
    },
    nameFields: ['name'],
    callNodes: ['call_expression'],
    referenceNodes: ['simple_identifier'],
    importNodes: ['import_header'],
  },
  scala: {
    // A member is importable unless it is private, as in Java.
    exportedByDefault: true,
    wasmFile: 'tree-sitter-scala.wasm',
    extensions: ['.scala', '.sc'],
    nodeMap: {
      'class_definition': 'class',
      'function_definition': 'method',
      'trait_definition': 'interface',
    },
    nameFields: ['name'],
  },
  bash: {
    // Sourcing a script defines its functions in the caller's shell.
    exportedByDefault: true,
    wasmFile: 'tree-sitter-bash.wasm',
    extensions: ['.sh', '.bash'],
    nodeMap: {
      'function_definition': 'method',
    },
    nameFields: ['name'],
  },
  dart: {
    // Dart hides a symbol with a leading underscore.
    hiddenByPrefix: '_',
    wasmFile: 'tree-sitter-dart.wasm',
    extensions: ['.dart'],
    nodeMap: {
      'class_definition': 'class',
      'method_signature': 'method',
      'mixin_declaration': 'class',
    },
    nameFields: ['name'],
  },
  lua: {
    // Everything a Lua module defines lands in a table anyone can reach.
    exportedByDefault: true,
    wasmFile: 'tree-sitter-lua.wasm',
    extensions: ['.lua'],
    nodeMap: {
      'function_declaration': 'method',
    },
    nameFields: ['name'],
  },
  elixir: {
    wasmFile: 'tree-sitter-elixir.wasm',
    extensions: ['.ex', '.exs'],
    // `defmodule`/`def`/`defp`/`defmacro` are all `call` nodes (the keyword is the call's
    // target), so symbol extraction handles them in parse.ts rather than by node type.
    nodeMap: {},
    nameFields: ['name'],
  },
  objc: {
    // C has no visibility keyword, but `static` makes a symbol file-local; the storage
    // specifier is read in isExportedByDefault.
    exportedByDefault: true,
    wasmFile: 'tree-sitter-objc.wasm',
    extensions: ['.m', '.mm'],
    nodeMap: {
      'class_interface': 'class',
      'method_definition': 'method',
    },
    nameFields: ['name'],
  },
  html: {
    wasmFile: 'tree-sitter-html.wasm',
    extensions: ['.html', '.htm'],
    nodeMap: {},
    nameFields: ['name'],
  },
  css: {
    wasmFile: 'tree-sitter-css.wasm',
    extensions: ['.css'],
    nodeMap: {},
    nameFields: ['name'],
  },
  json: {
    wasmFile: 'tree-sitter-json.wasm',
    extensions: ['.json'],
    nodeMap: {},
    nameFields: ['name'],
  },
  yaml: {
    wasmFile: 'tree-sitter-yaml.wasm',
    extensions: ['.yaml', '.yml'],
    nodeMap: {},
    nameFields: ['name'],
  },
  markdown: {
    wasmFile: 'tree-sitter-markdown.wasm',
    extensions: ['.md', '.markdown'],
    nodeMap: {},
    nameFields: ['name'],
  },
  vue: {
    wasmFile: 'tree-sitter-vue.wasm',
    extensions: ['.vue'],
    nodeMap: {},
    nameFields: ['name'],
  },
  svelte: {
    wasmFile: 'tree-sitter-svelte.wasm',
    extensions: ['.svelte'],
    nodeMap: {},
    nameFields: ['name'],
  },
  perl: {
    wasmFile: 'tree-sitter-perl.wasm',
    extensions: ['.pl', '.pm'],
    nodeMap: {},
    nameFields: ['name'],
  },
  r: {
    wasmFile: 'tree-sitter-r.wasm',
    extensions: ['.r', '.R'],
    nodeMap: {},
    nameFields: ['name'],
  },
  haskell: {
    wasmFile: 'tree-sitter-haskell.wasm',
    extensions: ['.hs'],
    nodeMap: {},
    nameFields: ['name'],
  },
  clojure: {
    wasmFile: 'tree-sitter-clojure.wasm',
    extensions: ['.clj', '.cljs'],
    nodeMap: {},
    nameFields: ['name'],
  },
  erlang: {
    wasmFile: 'tree-sitter-erlang.wasm',
    extensions: ['.erl'],
    nodeMap: {},
    nameFields: ['name'],
  },
  zig: {
    wasmFile: 'tree-sitter-zig.wasm',
    extensions: ['.zig'],
    nodeMap: {},
    nameFields: ['name'],
  },
};

/**
 * Single source of truth for extension -> language key. Built once from
 * LANGUAGE_CONFIGS so adding a language there auto-wires it into the build
 * walker (build.ts) and the parser (parse.ts) — no second Set to drift.
 * All extensions are lower-case; callers should lower-case the ext before
 * lookup.
 */
export const EXT_TO_LANG: Map<string, string> = new Map();
for (const [langKey, cfg] of Object.entries(LANGUAGE_CONFIGS)) {
  for (const ext of cfg.extensions) EXT_TO_LANG.set(ext.toLowerCase(), langKey);
}

/** Resolve a file extension to its language key, or undefined if unsupported. */
export function langForExt(ext: string): string | undefined {
  return EXT_TO_LANG.get(ext.toLowerCase());
}
