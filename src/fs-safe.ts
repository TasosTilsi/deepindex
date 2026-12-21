import { readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';

function escapes(base: string, target: string): boolean {
  const rel = relative(base, target);
  return rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

/**
 * Read `relPath` from `root`, refusing anything that leaves the root.
 *
 * `files.path` comes from the repository, and a cloned repo can ship a `.deepindex.db`
 * with `path = '../../secret'`. Check both the literal path and the symlink-resolved
 * path before returning any bytes: a repository-local symlink is just as effective.
 */
export function readTextWithin(root: string, relPath: string): string {
  if (isAbsolute(relPath)) {
    throw new Error(
      `refusing to read absolute path ${relPath}; indexed paths must be relative to ${root}`
    );
  }
  const base = realpathSync(resolve(root));
  const full = resolve(base, relPath);
  if (escapes(base, full)) {
    throw new Error(`refusing to read ${relPath}: it escapes the indexed root ${base}`);
  }
  const real = realpathSync(full);
  if (escapes(base, real)) {
    throw new Error(
      `refusing to read ${relPath}: it resolves outside the indexed root ${base}`
    );
  }
  return readFileSync(real, 'utf8');
}
