// Performance guard for the parser collectors. A regression like the ones fixed in
// 0.4.0 (per-node `.text`, ancestor walks through WASM parent getters, per-occurrence
// descendant rescans) turned a 100 KB file into tens of seconds. The ceiling is
// deliberately generous: this test exists to catch a return of that behaviour, not to
// benchmark the machine it runs on.

import { describe, it, expect } from 'vitest';
import { parseFile } from '../src/graph/parse.js';

function syntheticSource(functions: number): string {
  const parts: string[] = ['import { helper } from "./helper.js";'];
  for (let index = 0; index < functions; index++) {
    parts.push(
      `export function compute${index}(input${index}: Record<string, number>): number {`,
      `  const local${index} = helper(input${index}.value, "label${index}");`,
      `  return local${index} + input${index}.value * ${index + 1};`,
      `}`
    );
  }
  return parts.join('\n');
}

describe('parser performance guard', () => {
  it('parses a ~2,500-declaration file within a generous ceiling', async () => {
    const content = syntheticSource(2_500);
    expect(content.length).toBeGreaterThan(100_000);
    const started = performance.now();
    const result = await parseFile('src/synthetic.ts', content, '.ts');
    const elapsed = performance.now() - started;
    expect(result.symbols.length).toBeGreaterThanOrEqual(2_500);
    // Sequential parse of this size is well under a second on the machine this was
    // measured on; 10 s only fires on an algorithmic regression.
    expect(elapsed).toBeLessThan(10_000);
  });
});
