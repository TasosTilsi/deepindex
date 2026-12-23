// `deepindex semantic` verbs (v0.4.0): setup is the explicit bootstrap and the
// only command besides `install` that may fetch; status reports the degradation
// contract; on/off edit only the config.
import { existsSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import type Database from 'better-sqlite3';
import { initDb } from '../graph/db.js';
import { commandError, commandOk, type CommandResult } from '../commands/result.js';
import { loadSemanticConfig, updateSemanticConfig } from './config.js';
import {
  MODEL_CONFIGS,
  checkModelPath,
  fetchModel,
  hasCachedModel,
  modelCacheDir,
  readModelMarker,
  resolveModelName,
  resolveModelRevision,
  type ModelMarker,
} from './embedder.js';
import { embed, embedStatus, semanticState, type SemanticStateName } from './embed.js';

export interface SemanticSetupOptions {
  repoPath: string;
  dbPath?: string;
  /** Model key (`minilm` | `bge`); defaults to the configured one. */
  model?: string;
  /** CLI override; when set, it is validated and persisted to the config. */
  modelPath?: string;
  full?: boolean;
  /** Test seams: the one network call and the embed run. */
  fetchModel?: (model: string) => Promise<void>;
  embed?: (
    db: Database.Database,
    opts: { rootDir: string; full?: boolean; model: string; modelPath?: string }
  ) => Promise<{ embedded: number }>;
}

/**
 * `semantic setup [repo]`: validate the model selection, fetch the pinned
 * revision (unless a local export is configured), write `enabled = true` and
 * embed the current index when one exists.
 *
 * Exit codes: 2 for usage/config (bad repo or model, invalid model_path),
 * 1 for fetch/verify/load/embed failures.
 */
export async function semanticSetup(opts: SemanticSetupOptions): Promise<CommandResult> {
  const repoPath = resolve(opts.repoPath);
  if (!existsSync(repoPath)) {
    return commandError(`deepindex semantic setup: repository not found: ${repoPath}`);
  }
  const cfg = loadSemanticConfig(repoPath);
  const modelKey = (opts.model ?? cfg.model) as keyof typeof MODEL_CONFIGS;
  if (!(modelKey in MODEL_CONFIGS)) {
    return commandError(
      `deepindex semantic setup: invalid --model: ${String(opts.model)} (expected minilm | bge)`
    );
  }
  const model = MODEL_CONFIGS[modelKey].name;
  // Precedence: CLI --model-path > DEEPINDEX_MODEL_PATH > [semantic] model_path
  // > the fetched cache. loadSemanticConfig already folds env over TOML.
  const cliPath = opts.modelPath === undefined ? undefined : resolve(opts.modelPath);
  const modelPath = cliPath ?? cfg.modelPath;
  if (modelPath) {
    const check = checkModelPath(modelPath);
    if (!check.ok) return commandError(`deepindex semantic setup: ${check.message}`);
  }
  // The config loader deliberately ignores a model_path outside the repository (a cloned
  // repo must not point the embedder at arbitrary host paths). Persist only an in-repo path,
  // relative, so it also survives checkout moves; an external directory stays this-run-only
  // and is used through DEEPINDEX_MODEL_PATH thereafter.
  const insideRepo =
    cliPath === undefined
      ? undefined
      : (() => {
          const rel = relative(repoPath, cliPath);
          return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)
            ? rel.split(sep).join('/')
            : undefined;
        })();
  const externalPath = cliPath !== undefined && insideRepo === undefined;

  if (!modelPath && !hasCachedModel(model)) {
    const fetchFn = opts.fetchModel ?? fetchModel;
    try {
      await fetchFn(model);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return commandError(`deepindex semantic setup: ${message}`, 1);
    }
  }

  try {
    updateSemanticConfig(repoPath, {
      enabled: true,
      model: modelKey,
      ...(insideRepo ? { modelPath: insideRepo } : {}),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return commandError(`deepindex semantic setup: could not write .deepindex.toml (${message})`, 1);
  }

  const where = modelPath ? `local ${modelPath}` : `cache ${modelCacheDir()}`;
  const externalNote =
    externalPath && modelPath
      ? `; set DEEPINDEX_MODEL_PATH=${modelPath} so later runs use this local model`
      : '';
  const dbPath = resolve(opts.dbPath ?? '.deepindex.db');
  if (!existsSync(dbPath)) {
    return commandOk(
      `semantic ready — model ${model} (${where}); no index at ${dbPath} — run \`deepindex index ${repoPath}\` to embed${externalNote}`
    );
  }

  const db = initDb(dbPath);
  try {
    const run = opts.embed ?? embed;
    const result = await run(db, {
      rootDir: repoPath,
      full: opts.full,
      model,
      modelPath,
    });
    return commandOk(
      `semantic ready — model ${model} (${where}); embedded ${result.embedded}${externalNote}`
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return commandError(`deepindex semantic setup: ${message}`, 1);
  } finally {
    db.close();
  }
}

export interface SemanticStatusOptions {
  repoPath: string;
  dbPath?: string;
  json?: boolean;
}

export interface SemanticStatusPayload {
  state: SemanticStateName;
  enabled: boolean;
  model: string;
  modelKey: 'minilm' | 'bge';
  revision: string | null;
  cached: boolean;
  marker: ModelMarker | null;
  cacheDir: string;
  modelPath?: string;
  vectors: number;
  coverage: number;
  vecOk: boolean;
  reason: string | null;
}

/** `semantic status [repo] [--json]`: reports one of the four states. Exit 0 always. */
export function semanticStatus(opts: SemanticStatusOptions): CommandResult {
  const repoPath = resolve(opts.repoPath);
  const cfg = loadSemanticConfig(repoPath);
  const model = resolveModelName(cfg);
  const marker = readModelMarker(model, cfg.modelPath);
  const dbPath = resolve(opts.dbPath ?? '.deepindex.db');

  let db: Database.Database | null = null;
  try {
    if (existsSync(dbPath)) db = initDb(dbPath);
    const st = semanticState(db, repoPath);
    let coverage = 0;
    try {
      if (db) coverage = embedStatus(db, repoPath).coverage ?? 0;
    } catch {
      // Coverage is informational; a corpus read must not fail status.
    }
    const payload: SemanticStatusPayload = {
      state: st.state,
      enabled: st.enabled,
      model: st.model,
      modelKey: cfg.model,
      revision: resolveModelRevision(st.model) ?? null,
      cached: st.cached,
      marker,
      cacheDir: modelCacheDir(),
      ...(st.modelPath ? { modelPath: st.modelPath } : {}),
      vectors: st.vectors,
      coverage,
      vecOk: st.vecOk,
      reason: st.reason ?? null,
    };
    if (opts.json) return commandOk(JSON.stringify(payload, null, 2));

    const lines = [
      `state: ${payload.state}`,
      `model: ${payload.model} (${payload.modelKey}, revision ${payload.revision ?? 'unpinned'})`,
      `model source: ${payload.modelPath ?? payload.cacheDir} (${payload.cached ? 'cached' : 'not cached'})`,
      `vectors: ${payload.vectors}, coverage: ${(payload.coverage * 100).toFixed(1)}%`,
      `vector tables: ${payload.vecOk ? 'available' : 'unavailable'}`,
    ];
    if (payload.reason) lines.push(`reason: ${payload.reason}`);
    return commandOk(lines.join('\n'));
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const payload: SemanticStatusPayload = {
      state: 'degraded',
      enabled: cfg.enabled,
      model,
      modelKey: cfg.model,
      revision: resolveModelRevision(model) ?? null,
      cached: hasCachedModel(model, cfg.modelPath),
      marker,
      cacheDir: modelCacheDir(),
      ...(cfg.modelPath ? { modelPath: cfg.modelPath } : {}),
      vectors: 0,
      coverage: 0,
      vecOk: false,
      reason: message,
    };
    return opts.json
      ? commandOk(JSON.stringify(payload, null, 2))
      : commandOk(`state: degraded\nreason: ${message}`);
  } finally {
    db?.close();
  }
}

/** `semantic on|off [repo]`: config edit only. `on` points at setup when the
 *  model is missing. */
export function semanticSetEnabled(repoPathInput: string, enabled: boolean): CommandResult {
  const repoPath = resolve(repoPathInput);
  if (!existsSync(repoPath)) {
    return commandError(
      `deepindex semantic ${enabled ? 'on' : 'off'}: repository not found: ${repoPath}`
    );
  }
  const changed = updateSemanticConfig(repoPath, { enabled });
  if (!enabled) return commandOk(changed ? 'semantic disabled' : 'semantic already disabled');

  const cfg = loadSemanticConfig(repoPath);
  if (!hasCachedModel(resolveModelName(cfg), cfg.modelPath)) {
    return commandOk('semantic enabled — run `deepindex semantic setup` to fetch the model');
  }
  return commandOk(changed ? 'semantic enabled' : 'semantic already enabled');
}
