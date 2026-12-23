import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { LANGUAGE_CONFIGS } from '../src/parser/languages.js';
import { parseFile } from '../src/graph/parse.js';

/**
 * The grammar inventory, in both directions.
 *
 * A pre-release review measured this hole: deleting `zig` from `LANGUAGE_CONFIGS` left 472/472
 * passing, and so did deleting `.tree-sitter/tree-sitter-zig.wasm`. Eight of the declared grammars
 * (html, css, vue, svelte, haskell, clojure, erlang, zig) had no test that parsed anything, so their
 * declared support was unverified in both directions — a config whose grammar is missing, and a
 * grammar nothing declares.
 */
describe('the grammar inventory', () => {
  const wasmDir = join(process.cwd(), '.tree-sitter');
  const shipped = readdirSync(wasmDir).filter((name) => name.endsWith('.wasm'));

  it('ships a wasm for every declared language', () => {
    for (const [key, config] of Object.entries(LANGUAGE_CONFIGS)) {
      expect(config.wasmFile, `${key} declares a grammar file`).toMatch(/\.wasm$/);
      expect(shipped, `${key} → ${config.wasmFile}`).toContain(config.wasmFile);
    }
  });

  it('declares a language for every shipped grammar', () => {
    const declared = new Set(Object.values(LANGUAGE_CONFIGS).map((c) => c.wasmFile));
    expect(shipped.filter((name) => !declared.has(name))).toEqual([]);
  });

  it('maps every extension it claims to exactly one language', () => {
    const owner = new Map<string, string>();
    for (const [key, config] of Object.entries(LANGUAGE_CONFIGS)) {
      for (const ext of config.extensions) {
        expect(owner.has(ext), `${ext} claimed by ${owner.get(ext)} and ${key}`).toBe(false);
        owner.set(ext, key);
      }
    }
  });
});

/**
 * These eight grammars were declared but never parsed by any test, so a grammar
 * whose node types did not load — or a vendored wasm that was the wrong grammar —
 * could pass the inventory checks above. `strict: true` turns a missing language
 * or a tree with parse errors into a throw, so each sample proves the grammar
 * actually loads and consumes the file (issue #23.4).
 */
describe('grammar parse fixtures', () => {
  const SAMPLES: Array<{ ext: string; file: string }> = [
    { ext: '.html', file: 'sample.html' },
    { ext: '.css', file: 'sample.css' },
    { ext: '.vue', file: 'sample.vue' },
    { ext: '.svelte', file: 'sample.svelte' },
    { ext: '.hs', file: 'sample.hs' },
    { ext: '.clj', file: 'sample.clj' },
    { ext: '.erl', file: 'sample.erl' },
    { ext: '.zig', file: 'sample.zig' },
  ];

  it('loads every declared grammar and parses a valid sample without errors', async () => {
    for (const { ext, file } of SAMPLES) {
      const path = join(process.cwd(), 'fixtures/grammar-samples', file);
      const content = readFileSync(path, 'utf8');
      const parsed = await parseFile(path, content, ext, { strict: true });
      expect(parsed, `${ext} produced a parse result`).toBeDefined();
    }
  });
});
