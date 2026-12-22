import { describe, it, expect } from 'vitest';
import { pathKind, pathNoiseFactor } from '../src/graph/path-noise.js';

describe('path noise classification', () => {
  it('classifies generated, vendored, test and source paths', () => {
    expect(pathKind('dist/index.js')).toBe('generated');
    expect(pathKind('apps/web/.tmp/next/chunk.js')).toBe('generated');
    expect(pathKind('vendor/pdf.worker.min.mjs')).toBe('generated');
    expect(pathKind('vendor/pdf.min.mjs')).toBe('generated');
    expect(pathKind('node_modules/foo/index.js')).toBe('vendored');
    expect(pathKind('third_party/lib/x.ts')).toBe('vendored');
    expect(pathKind('tests/recall.test.ts')).toBe('test');
    expect(pathKind('src/__tests__/x.ts')).toBe('test');
    expect(pathKind('packages/app/src/recall.ts')).toBe('source');
  });

  it('gives source the best factor and generated the worst', () => {
    const source = pathNoiseFactor('src/recall.ts');
    const test = pathNoiseFactor('tests/recall.test.ts');
    const vendored = pathNoiseFactor('vendor/lib.min.js');
    expect(source).toBe(1);
    expect(test).toBeLessThan(source);
    expect(vendored).toBeLessThan(test);
  });
});
