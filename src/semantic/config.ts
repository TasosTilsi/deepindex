import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { isAbsolute, join, normalize, relative, resolve } from 'node:path';

// [semantic] / [hooks] config sections in .deepindex.toml — same
// regex-per-section pattern as loadConfig in health.ts (R5). Unknown values
// fall back to defaults without throwing (CONTEXT: config key naming edge
// cases; v0.4.0: semantic is on by default, an explicit `enabled = false`
// keeps the lexical-only posture).

export interface SemanticConfig {
  enabled: boolean;
  model: 'minilm' | 'bge';
  /**
   * Absolute path to a local model directory (issue #6). When set, the embedder reads
   * the ONNX export from there instead of the fetched cache and makes no network
   * request at all — the offline/air-gapped path. Absent when unconfigured, so the
   * object shape is unchanged for everyone who does not use it.
   */
  modelPath?: string;
}

export interface HooksConfig {
  sessionBudgetMs: number;
}

export const DEFAULT_SEMANTIC_CONFIG: SemanticConfig = {
  enabled: true,
  model: 'minilm',
};

export const DEFAULT_HOOKS_CONFIG: HooksConfig = { sessionBudgetMs: 10000 };

/** [semantic] section: `enabled = true|false`, `model = minilm|bge`. */
/** True when `target` is inside `root` (or is it). Prefix-safe: `relative` is not `startsWith`. */
function isInside(root: string, target: string): boolean {
  const rel = relative(resolve(root), resolve(target));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

export function loadSemanticConfig(repoPath: string): SemanticConfig {
  const tomlPath = join(repoPath, '.deepindex.toml');
  if (!existsSync(tomlPath)) return { ...DEFAULT_SEMANTIC_CONFIG };
  let text: string;
  try {
    text = readFileSync(tomlPath, 'utf8');
  } catch {
    return { ...DEFAULT_SEMANTIC_CONFIG };
  }
  const sectionMatch = text.match(/\[semantic\]([\s\S]*?)(?=\n\[|$)/);
  if (!sectionMatch) return { ...DEFAULT_SEMANTIC_CONFIG };
  const block = sectionMatch[1] ?? '';
  const enabledMatch = block.match(/enabled\s*=\s*(true|false)/);
  const modelMatch = block.match(/model\s*=\s*(minilm|bge)/);
  // Quoted first: a path may contain spaces and a bare form may carry a comment.
  const pathMatch = block.match(/model_path\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s#]+))/);
  const fromToml = (pathMatch?.[1] ?? pathMatch?.[2] ?? pathMatch?.[3])?.trim() || undefined;
  const fromEnv = process.env.DEEPINDEX_MODEL_PATH?.trim() || undefined;
  const rawPath = fromEnv ?? fromToml;

  const config: SemanticConfig = {
    enabled: enabledMatch ? enabledMatch[1] === 'true' : DEFAULT_SEMANTIC_CONFIG.enabled,
    model: modelMatch ? (modelMatch[1] as 'minilm' | 'bge') : DEFAULT_SEMANTIC_CONFIG.model,
  };
  if (rawPath) {
    // An environment value is relative to the cwd (a CI injection); a configured one
    // belongs to the repository, like every other path in this file.
    const base = fromEnv ? process.cwd() : repoPath;
    const resolved = isAbsolute(rawPath) ? normalize(rawPath) : resolve(base, rawPath);
    if (fromEnv || isInside(repoPath, resolved)) {
      config.modelPath = resolved;
    } else {
      // A repository is untrusted input, and its config can point the loader at any directory on
      // this machine — including one holding a model file it did not have to ship. The escape
      // hatch is the user's own environment variable, which the repository cannot set.
      console.error(
        `deepindex: [semantic] model_path resolves outside the repository (${resolved}) — ignoring it. Set DEEPINDEX_MODEL_PATH to point at a model directory of your own.`
      );
    }
  }
  return config;
}

export interface SemanticConfigPatch {
  enabled?: boolean;
  model?: 'minilm' | 'bge';
  /** Absolute path written back as a quoted TOML string. */
  modelPath?: string;
}

/** Locate the `[semantic]` section by line, so updates never touch another section. */
function semanticSectionBounds(lines: string[]): { header: number; end: number } | null {
  const header = lines.findIndex((line) => /^\s*\[semantic\]\s*(?:#.*)?$/.test(line));
  if (header === -1) return null;
  let end = lines.length;
  for (let i = header + 1; i < lines.length; i++) {
    if (/^\s*\[/.test(lines[i]!)) {
      end = i;
      break;
    }
  }
  return { header, end };
}

/**
 * Idempotent `[semantic]` editor (v0.4.0). Updates only the requested keys,
 * creating the section when absent. The rest of the file — other keys, other
 * sections, comments, ordering — is preserved: every other line is copied
 * verbatim and an existing key keeps its inline comment.
 *
 * Returns true when the file changed.
 */
export function updateSemanticConfig(repoRoot: string, patch: SemanticConfigPatch): boolean {
  const path = join(repoRoot, '.deepindex.toml');
  const original = existsSync(path) ? readFileSync(path, 'utf8') : '';
  const lines = original === '' ? [] : original.replace(/\n$/, '').split('\n');
  const wanted: Array<['enabled' | 'model' | 'modelPath', string]> = [];
  if (patch.enabled !== undefined) wanted.push(['enabled', String(patch.enabled)]);
  if (patch.model !== undefined) wanted.push(['model', patch.model]);
  if (patch.modelPath !== undefined) wanted.push(['modelPath', JSON.stringify(patch.modelPath)]);
  if (wanted.length === 0) return false;

  const bounds = semanticSectionBounds(lines);
  if (!bounds) {
    const entries = wanted.map(([key, value]) => `${key === 'modelPath' ? 'model_path' : key} = ${value}`);
    while (lines.length > 0 && lines[lines.length - 1]!.trim() === '') lines.pop();
    if (lines.length > 0) lines.push('');
    lines.push('[semantic]', ...entries);
  } else {
    let insertAt = bounds.end;
    // Keep the blank separator between sections: insert before it.
    while (insertAt > bounds.header + 1 && lines[insertAt - 1]!.trim() === '') insertAt--;
    for (const [key, value] of wanted) {
      const name = key === 'modelPath' ? 'model_path' : key;
      const row = lines.findIndex(
        (line, i) => i > bounds.header && i < bounds.end && new RegExp(`^\\s*${name}\\s*=`).test(line)
      );
      if (row !== -1) {
        const current = lines[row]!;
        const comment = /\s*(#.*)$/.exec(current)?.[1];
        lines[row] = `${name} = ${value}${comment ? ` ${comment}` : ''}`;
      } else {
        lines.splice(insertAt++, 0, `${name} = ${value}`);
      }
    }
  }

  const next = lines.length === 0 ? '' : `${lines.join('\n')}\n`;
  if (next === original) return false;
  writeFileSync(path, next);
  return true;
}

/** [hooks] section: `session_budget_ms = <int>` (D-26c, default 10000). */
export function loadHooksConfig(repoPath: string): HooksConfig {
  const tomlPath = join(repoPath, '.deepindex.toml');
  if (!existsSync(tomlPath)) return { ...DEFAULT_HOOKS_CONFIG };
  let text: string;
  try {
    text = readFileSync(tomlPath, 'utf8');
  } catch {
    return { ...DEFAULT_HOOKS_CONFIG };
  }
  const sectionMatch = text.match(/\[hooks\]([\s\S]*?)(?=\n\[|$)/);
  if (!sectionMatch) return { ...DEFAULT_HOOKS_CONFIG };
  const block = sectionMatch[1] ?? '';
  const budgetMatch = block.match(/session_budget_ms\s*=\s*(\d+)/);
  if (!budgetMatch) return { ...DEFAULT_HOOKS_CONFIG };
  const n = Number.parseInt(budgetMatch[1] ?? '', 10);
  if (!Number.isFinite(n) || n < 0) return { ...DEFAULT_HOOKS_CONFIG };
  return { sessionBudgetMs: n };
}