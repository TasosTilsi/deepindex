// Fingerprint regression suite (PR #26 review, finding F1).
//
// `symbol_fingerprints` feeds `similarSymbols` / `analyze similar`. SimHash only
// discriminates when its inputs carry entropy: the previous normaliser mapped every
// identifier to the single token `I`, so any identifier-majority body voted exactly
// `fnv1a64('I')` and the whole corpus collapsed onto one hash (measured on a 4775-symbol
// repository: 178 distinct hashes, and a 3673-token function shared a hash with a
// 3-token one). The contract that must survive the fix is rename invariance: two bodies
// that differ only in identifier names are the same structure and must hash the same.

import { describe, it, expect } from 'vitest';
import { simhash } from '../src/graph/reference-graph.js';

/** similarity = 1 - hamming(hashA, hashB) / 64, the same measure `similarSymbols` uses. */
function similarity(a: string, b: string): number {
  let bits = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let distance = 0;
  while (bits > 0n) {
    distance += Number(bits & 1n);
    bits >>= 1n;
  }
  return 1 - distance / 64;
}

describe('simhash fingerprints', () => {
  it('gives identifier-heavy bodies distinct hashes instead of collapsing them', () => {
    const bodies = [
      ['alpha', 'beta', 'gamma', 'delta'],
      ['one', 'two', 'three'],
      ['x', 'y', 'z', 'w', 'v', 'u'],
      ['parse', 'tokenize', 'emit', 'walk', 'resolve', 'bind', 'emit', 'walk'],
    ];
    const hashes = new Set(bodies.map((body) => simhash(body)));
    expect(hashes.size).toBe(bodies.length);
  });

  it('does not reduce a body to its bag of tokens', () => {
    // Same multiset, different order: this is what makes the hash structural
    // rather than a word count.
    const ordered = ['if', '(', 'cond', ')', '{', 'return', 'early', '}'];
    const reordered = ['{', 'return', 'early', '}', 'if', '(', 'cond', ')'];
    expect(simhash(ordered)).not.toBe(simhash(reordered));
  });

  it('is invariant under a consistent rename', () => {
    const original = [
      'export', 'function', 'add', '(', 'left', ',', 'right', ')',
      '{', 'return', 'left', '+', 'right', '}',
    ];
    const renamed = original.map(
      (token) => ({ add: 'sum', left: 'first', right: 'second' })[token] ?? token
    );
    expect(simhash(renamed)).toBe(simhash(original));
  });

  it('treats two one-identifier bodies as the same structure', () => {
    // Invariance must not be "fixed" by hashing raw names: `alpha` and `beta` are
    // structurally identical declarations.
    expect(simhash(['alpha'])).toBe(simhash(['beta']));
  });

  it('is deterministic across calls', () => {
    const body = ['function', 'f', '(', 'a', ')', '{', 'while', '(', 'a', ')', '{', 'a', '-', '-', '}', '}'];
    expect(simhash(body)).toBe(simhash(body));
    expect(simhash(body)).toMatch(/^[0-9a-f]{16}$/);
  });

  it('ranks a near-duplicate above an unrelated body', () => {
    const base = [
      'export', 'function', 'total', '(', 'items', ')', '{',
      'let', 'sum', '=', '0', ';',
      'for', '(', 'const', 'item', 'of', 'items', ')', '{',
      'sum', '+=', 'item', '.', 'price', ';', '}',
      'return', 'sum', ';', '}',
    ];
    // One extra statement: a near-duplicate.
    const nearDuplicate = [...base.slice(0, 30), 'log', '(', 'sum', ')', ';', ...base.slice(30)];
    const unrelated = [
      'interface', 'Config', '{', 'host', ':', 'string', ';', 'port', ':', 'number', ';', '}',
    ];

    expect(similarity(simhash(base), simhash(nearDuplicate))).toBeGreaterThanOrEqual(0.7);
    expect(similarity(simhash(base), simhash(unrelated))).toBeLessThan(0.7);
  });
});
