// The fingerprint body is bounded: a minified file can pack thousands of symbols onto
// one enormous line, and tokenizing that line once per symbol made an index run hang.

import { describe, it, expect } from 'vitest';
import { makeRefDb, addFile, addSymbol } from './helpers/ref-db.js';
import { writeFingerprints } from '../src/graph/reference-graph.js';

describe('writeFingerprints', () => {
  it('bounds the tokenized span for symbols that all cover one huge line', () => {
    const db = makeRefDb();
    try {
      const fileId = addFile(db, 'vendor/bundle.min.js');
      const line = 'word '.repeat(40_000); // ~200 KB on a single line
      const content = `${line}\n`;
      const symbols = [];
      for (let index = 0; index < 20; index++) {
        const id = addSymbol(db, fileId, `symbol${index}`, { startLine: 0, endLine: 0 });
        symbols.push({ id, startLine: 0, endLine: 0 });
      }
      writeFingerprints(db, fileId, content, symbols);
      const counts = db
        .prepare('SELECT token_count AS count FROM symbol_fingerprints')
        .all() as { count: number }[];
      expect(counts).toHaveLength(20);
      for (const row of counts) expect(row.count).toBeLessThanOrEqual(4096);
    } finally {
      db.close();
    }
  });
});
