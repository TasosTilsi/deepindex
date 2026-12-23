// One reader for `.deepindex.toml`. Four section loaders (health, semantic x2, index ignore)
// each carried the same "existsSync → readFileSync → regex section → regex key" skeleton; the
// helpers below are the shared first half. Key parsing stays with each section, because each
// has its own contract (a bad `repair_below` throws, a bad ignore list is ignored).

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Raw `.deepindex.toml` text, or null when the file is absent or unreadable. */
export function readToml(repoPath: string): string | null {
  const path = join(repoPath, '.deepindex.toml');
  if (!existsSync(path)) return null;
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

/** Body of `[section]`, or null when the file or that section is absent. */
export function tomlSection(text: string | null, section: string): string | null {
  if (text === null) return null;
  const match = text.match(new RegExp(`\\[${section}\\]([\\s\\S]*?)(?=\\n\\[|$)`));
  return match ? (match[1] ?? '') : null;
}
