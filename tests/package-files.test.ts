// What the npm tarball ships is a product decision, not an accident of the filesystem: the
// release docs are useful offline, the archive is not. This pins the exclude order npm needs
// (a negation only applies after the positive entry it narrows).

import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8')) as {
  files: string[];
};

describe('published files', () => {
  it('ships the current docs but not docs/archive', () => {
    expect(pkg.files).toContain('docs');
    expect(pkg.files).toContain('!docs/archive/**');
    expect(pkg.files.indexOf('!docs/archive/**')).toBeGreaterThan(pkg.files.indexOf('docs'));
  });
});
