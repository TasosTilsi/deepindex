import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Directories the walks never descend into (issue #10): version control, dependency
 * trees, build output, coverage, virtualenvs, and the regenerable caches and scratch
 * space of common toolchains. Repos extend this per project with
 * `[index] ignore = [...]` in .deepindex.toml.
 *
 * One set, imported by both the index walk and the markdown corpus walk, so the
 * symbol graph and the doc corpus can never disagree about what is source.
 */
const DEFAULT_IGNORED_DIRS: ReadonlySet<string> = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'coverage',
  '.omc',
  '.planning',
  '.claude',
  // Agent harness state (plans, task briefs, scratchpads, skill reports). Not project
  // source: indexing these polluted symbols, refs, hotspots and the architecture view.
  '.superpowers',
  '.scratch',
  '.serena',
  '.opencode',
  '.windsurf',
  '.next',
  // DeepIndex's own state (session notes, backups): not source, and a backup can hold a
  // copy of every indexed file (issue #27, H1).
  '.deepindex',
  '.deepindex-backup',
  'out',
  'target',
  '__pycache__',
  '.venv',
  'venv',
  '.cache',
  // Regenerable toolchain caches and scratch dirs (issue #10). An Nx workspace
  // keeps project-graph.json and source maps under .nx, which are large and are
  // not source; a scratch tmp/ can hold copies of entire projects.
  '.nx',
  '.turbo',
  '.output',
  '.gradle',
  '.idea',
  '.nuxt',
  '.svelte-kit',
  '.parcel-cache',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.terraform',
  '.dart_tool',
  'bower_components',
  'jspm_packages',
  'DerivedData',
  'Pods',
  'tmp',
  // Next.js/other toolchains keep dev-server output under `.tmp`; it is generated
  // bundle code, not project source (open-design carried 299 such files).
  '.tmp',
]);

/** Files larger than this are not parsed: minified bundles and generated blobs would
 *  otherwise dominate an index run. Override with `[index] max_file_bytes`. */
export const DEFAULT_MAX_FILE_BYTES = 2_097_152;
/** Hard ceiling for `[index] max_file_bytes`: the repository cannot raise it past this. */
const MAX_FILE_BYTES_CEILING = 64 * 1024 * 1024;

interface IndexConfig {
  /** Extra directory names to skip, from `[index] ignore`. */
  ignore: string[];
  /** Parse cap in bytes, from `[index] max_file_bytes`. */
  maxFileBytes: number;
  /** Skip files git ignores, from `[index] respect_gitignore` (default true). */
  respectGitignore: boolean;
}

const DEFAULT_INDEX_CONFIG: IndexConfig = {
  ignore: [],
  maxFileBytes: DEFAULT_MAX_FILE_BYTES,
  respectGitignore: true,
};

/**
 * Reads `[index] ignore = ["a", "b"]` from .deepindex.toml. Hand-rolled like the
 * other section loaders in this codebase (no TOML dependency). A malformed value is
 * ignored rather than fatal: a bad ignore list must never stop an index run.
 */
function loadIndexConfig(repoPath: string): IndexConfig {
  const tomlPath = join(repoPath, '.deepindex.toml');
  if (!existsSync(tomlPath)) return { ...DEFAULT_INDEX_CONFIG };
  let text: string;
  try {
    text = readFileSync(tomlPath, 'utf8');
  } catch {
    return { ...DEFAULT_INDEX_CONFIG };
  }
  const section = text.match(/\[index\]([\s\S]*?)(?=\n\[|$)/);
  if (!section) return { ...DEFAULT_INDEX_CONFIG };
  const body = section[1] ?? '';
  const list = body.match(/ignore\s*=\s*\[([^\]]*)\]/);
  const ignore = (list?.[1] ?? '')
    .split(',')
    .map((entry) => entry.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);
  const capMatch = body.match(/max_file_bytes\s*=\s*(\d+)/);
  const cap = capMatch ? Number(capMatch[1]) : DEFAULT_MAX_FILE_BYTES;
  const gitignoreMatch = body.match(/respect_gitignore\s*=\s*(true|false)/i);
  return {
    ignore,
    // The cap comes from the repository's own config, so a hostile or careless
    // value must not make the indexer read a multi-gigabyte file whole.
    maxFileBytes:
      Number.isFinite(cap) && cap > 0 ? Math.min(cap, MAX_FILE_BYTES_CEILING) : DEFAULT_MAX_FILE_BYTES,
    respectGitignore:
      gitignoreMatch === null
        ? true
        : gitignoreMatch[1]!.toLowerCase() === 'true',
  };
}

/** The defaults plus whatever this repository configures. */
export function ignoredDirs(repoPath: string): Set<string> {
  return new Set([...DEFAULT_IGNORED_DIRS, ...loadIndexConfig(repoPath).ignore]);
}

/** The parse size cap this repository configures, in bytes. */
export function maxFileBytes(repoPath: string): number {
  return loadIndexConfig(repoPath).maxFileBytes;
}

/** Whether the walk should honour `.gitignore` (default true). */
export function respectGitignore(repoPath: string): boolean {
  return loadIndexConfig(repoPath).respectGitignore;
}
