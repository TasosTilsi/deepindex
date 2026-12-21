import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { initDb } from '../src/graph/db.js';
import { ensureVecTables } from '../src/semantic/vec.js';
import { loadSemanticConfig } from '../src/semantic/config.js';
import { modelMarkerPath, resolveModelRevision, MODEL_CONFIGS, SemanticUnavailableError } from '../src/semantic/embedder.js';
import { semanticSetEnabled, semanticSetup, semanticStatus } from '../src/semantic/setup.js';

function tempRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'deepindex-semantic-cli-'));
  writeFileSync(join(dir, '.deepindex.toml'), '[semantic]\nenabled = true\n');
  return dir;
}

/** A minimal local HuggingFace export: config, tokenizer and one ONNX weight. */
function fakeModelDir(repo: string): string {
  const dir = join(repo, 'models', 'minilm');
  for (const rel of ['config.json', 'tokenizer.json', 'onnx/model.onnx']) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), '{}');
  }
  return dir;
}

function run(
  args: string[],
  cwd: string
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    const tsxBin = resolve(process.cwd(), 'node_modules/.bin/tsx');
    const cli = resolve(process.cwd(), 'src/cli.ts');
    const child = spawn(tsxBin, [cli, ...args], {
      cwd,
      env: { ...process.env, DEEPINDEX_MODEL_CACHE_DIR: join(cwd, '.empty-model-cache') },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('close', (code) => resolveRun({ code, stdout, stderr }));
    child.on('error', (err) =>
      resolveRun({ code: -1, stdout, stderr: stderr + '\n' + err.message })
    );
  });
}

describe('semantic setup/status/on/off', { timeout: 30_000 }, () => {
  const envDir = mkdtempSync(join(tmpdir(), 'deepindex-semantic-cli-env-'));
  const emptyCache = join(envDir, 'empty-cache');
  let savedCache: string | undefined;
  let savedPath: string | undefined;

  beforeAll(() => {
    savedCache = process.env.DEEPINDEX_MODEL_CACHE_DIR;
    savedPath = process.env.DEEPINDEX_MODEL_PATH;
    process.env.DEEPINDEX_MODEL_CACHE_DIR = emptyCache;
    delete process.env.DEEPINDEX_MODEL_PATH;
  });

  afterAll(() => {
    if (savedCache === undefined) delete process.env.DEEPINDEX_MODEL_CACHE_DIR;
    else process.env.DEEPINDEX_MODEL_CACHE_DIR = savedCache;
    if (savedPath !== undefined) process.env.DEEPINDEX_MODEL_PATH = savedPath;
    rmSync(envDir, { recursive: true, force: true });
  });

  it('a local model_path performs zero network calls and embeds the index', async () => {
    const repo = tempRepo();
    const modelPath = fakeModelDir(repo);
    const dbPath = join(repo, '.deepindex.db');
    initDb(dbPath).close();
    const fetchModel = vi.fn(async () => {});
    try {
      const r = await semanticSetup({
        repoPath: repo,
        dbPath,
        modelPath,
        fetchModel,
        embed: async () => ({ embedded: 4 }),
      });
      expect(r.exitCode).toBe(0);
      expect(fetchModel).not.toHaveBeenCalled();
      expect(r.output).toContain('embedded 4');
      const cfg = loadSemanticConfig(repo);
      expect(cfg).toMatchObject({ enabled: true, model: 'minilm', modelPath });
      // An in-repo model directory is persisted relative to the repo root, not as an
      // absolute path, so the config survives a checkout move.
      expect(readFileSync(join(repo, '.deepindex.toml'), 'utf8')).toContain(
        'model_path = "models/minilm"'
      );
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('uses an external model_path for this run without persisting it', async () => {
    const repo = tempRepo();
    const external = mkdtempSync(join(tmpdir(), 'deepindex-external-model-'));
    for (const rel of ['config.json', 'tokenizer.json', 'onnx/model.onnx']) {
      mkdirSync(dirname(join(external, rel)), { recursive: true });
      writeFileSync(join(external, rel), '{}');
    }
    try {
      const fetchModel = vi.fn(async () => {});
      const r = await semanticSetup({
        repoPath: repo,
        dbPath: join(repo, 'none.db'),
        modelPath: external,
        fetchModel,
        embed: async () => ({ embedded: 0 }),
      });
      expect(r.exitCode).toBe(0);
      expect(fetchModel).not.toHaveBeenCalled();
      expect(r.output).toContain(`DEEPINDEX_MODEL_PATH=${external}`);
      // The loader refuses an out-of-repo model_path, so persisting it would silently
      // do nothing. The run uses it; later runs use the env var named in the message.
      expect(loadSemanticConfig(repo).modelPath).toBeUndefined();
      expect(readFileSync(join(repo, '.deepindex.toml'), 'utf8')).not.toContain('model_path');
    } finally {
      rmSync(external, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('persists --model bge and uses the pinned revision', async () => {
    const repo = tempRepo();
    const modelPath = fakeModelDir(repo);
    const fetchModel = vi.fn(async () => {});
    try {
      const r = await semanticSetup({
        repoPath: repo,
        dbPath: join(repo, 'missing.db'),
        model: 'bge',
        modelPath,
        fetchModel,
      });
      expect(r.exitCode).toBe(0);
      expect(fetchModel).not.toHaveBeenCalled();
      expect(loadSemanticConfig(repo).model).toBe('bge');
      expect(r.output).toContain(MODEL_CONFIGS.bge.name);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('an invalid model_path exits 2 without fetching', async () => {
    const repo = tempRepo();
    const fetchModel = vi.fn(async () => {});
    try {
      const r = await semanticSetup({
        repoPath: repo,
        modelPath: join(repo, 'nowhere'),
        fetchModel,
      });
      expect(r.exitCode).toBe(2);
      expect(r.error).toMatch(/not found/);
      expect(fetchModel).not.toHaveBeenCalled();
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('an invalid --model exits 2', async () => {
    const repo = tempRepo();
    try {
      const r = await semanticSetup({ repoPath: repo, model: 'gpt-4' });
      expect(r.exitCode).toBe(2);
      expect(r.error).toMatch(/invalid --model/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('a fetch failure exits 1', async () => {
    const repo = tempRepo();
    try {
      const r = await semanticSetup({
        repoPath: repo,
        fetchModel: async () => {
          throw new Error('offline');
        },
      });
      expect(r.exitCode).toBe(1);
      expect(r.error).toMatch(/offline/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('an unavailable optional dependency exits 1 with the install hint', async () => {
    const repo = tempRepo();
    try {
      const r = await semanticSetup({
        repoPath: repo,
        fetchModel: async () => {
          throw new SemanticUnavailableError('@huggingface/transformers is not installed');
        },
      });
      expect(r.exitCode).toBe(1);
      expect(r.error).toMatch(/install hint/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('with no index, setup succeeds and points at the index verb', async () => {
    const repo = tempRepo();
    const modelPath = fakeModelDir(repo);
    try {
      const r = await semanticSetup({
        repoPath: repo,
        dbPath: join(repo, 'none.db'),
        modelPath,
        fetchModel: async () => {},
      });
      expect(r.exitCode).toBe(0);
      expect(r.output).toMatch(/no index/);
      expect(r.output).toMatch(/deepindex index/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('status reports lexical-uncached with the JSON contract and exits 0', () => {
    const repo = tempRepo();
    try {
      const r = semanticStatus({ repoPath: repo, dbPath: join(repo, 'none.db'), json: true });
      expect(r.exitCode).toBe(0);
      const payload = JSON.parse(r.output) as Record<string, unknown>;
      expect(payload).toMatchObject({
        state: 'lexical-uncached',
        enabled: true,
        cached: false,
        model: MODEL_CONFIGS.minilm.name,
        modelKey: 'minilm',
        revision: resolveModelRevision(MODEL_CONFIGS.minilm.name),
        vectors: 0,
        vecOk: false,
      });
      expect(payload['reason']).toMatch(/semantic setup/);
      for (const key of ['marker', 'cacheDir', 'coverage']) {
        expect(payload).toHaveProperty(key);
      }
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('status reports lexical-disabled for an explicit enabled=false', () => {
    const repo = tempRepo();
    writeFileSync(join(repo, '.deepindex.toml'), '[semantic]\nenabled = false\n');
    try {
      const r = semanticStatus({ repoPath: repo, dbPath: join(repo, 'none.db'), json: true });
      expect(r.exitCode).toBe(0);
      expect((JSON.parse(r.output) as { state: string }).state).toBe('lexical-disabled');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('status reports ready with a marker, model revision and vector coverage', () => {
    const repo = tempRepo();
    const cacheDir = join(envDir, 'ready-cache');
    const model = MODEL_CONFIGS.minilm.name;
    const saved = process.env.DEEPINDEX_MODEL_CACHE_DIR;
    process.env.DEEPINDEX_MODEL_CACHE_DIR = cacheDir;
    mkdirSync(join(cacheDir, model), { recursive: true });
    writeFileSync(
      modelMarkerPath(model),
      JSON.stringify({
        model,
        revision: resolveModelRevision(model),
        verified: [],
        fetchedAt: '2026-01-01T00:00:00.000Z',
      })
    );
    const dbPath = join(repo, '.deepindex.db');
    const db = initDb(dbPath);
    try {
      expect(ensureVecTables(db).ok).toBe(true);
      db.prepare(
        `INSERT INTO embeddings_meta (kind, doc_id, vec_rowid, hash, model, dim, source_path, embedded_at)
         VALUES ('entity', 'e-ready', 1, 'h', ?, 384, NULL, 1)`
      ).run(model);
      db.prepare('INSERT INTO entity_vecs(embedding) VALUES (?)').run(
        Buffer.from(new Float32Array(384).buffer)
      );
    } finally {
      db.close();
    }
    try {
      const r = semanticStatus({ repoPath: repo, dbPath, json: true });
      expect(r.exitCode).toBe(0);
      const payload = JSON.parse(r.output) as Record<string, unknown>;
      expect(payload).toMatchObject({
        state: 'ready',
        cached: true,
        vectors: 1,
        vecOk: true,
        reason: null,
      });
      expect((payload['marker'] as { revision: string }).revision).toBe(
        resolveModelRevision(model)
      );
    } finally {
      if (saved === undefined) delete process.env.DEEPINDEX_MODEL_CACHE_DIR;
      else process.env.DEEPINDEX_MODEL_CACHE_DIR = saved;
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('status exits 0 even for a missing repository', () => {
    const repo = join(envDir, 'does-not-exist');
    const r = semanticStatus({ repoPath: repo, json: true });
    expect(r.exitCode).toBe(0);
    expect((JSON.parse(r.output) as { state: string }).state).toBe('lexical-uncached');
  });

  it('off writes enabled=false; on rewrites it and points at setup when uncached', () => {
    const repo = tempRepo();
    try {
      const off = semanticSetEnabled(repo, false);
      expect(off.exitCode).toBe(0);
      expect(loadSemanticConfig(repo).enabled).toBe(false);

      const on = semanticSetEnabled(repo, true);
      expect(on.exitCode).toBe(0);
      expect(loadSemanticConfig(repo).enabled).toBe(true);
      expect(on.output).toMatch(/deepindex semantic setup/);
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('on stays quiet about setup when a local model is configured', () => {
    const repo = tempRepo();
    const modelPath = fakeModelDir(repo);
    writeFileSync(
      join(repo, '.deepindex.toml'),
      `[semantic]\nenabled = false\nmodel_path = ${JSON.stringify(modelPath)}\n`
    );
    try {
      const r = semanticSetEnabled(repo, true);
      expect(r.exitCode).toBe(0);
      expect(r.output).toBe('semantic enabled');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });

  it('CLI: setup --model-path exits 0 with no index, --model bogus exits 2, status exits 0', async () => {
    const repo = tempRepo();
    const modelPath = fakeModelDir(repo);
    try {
      const setup = await run(
        ['semantic', 'setup', repo, '--model-path', modelPath, '--db', join(repo, 'none.db')],
        repo
      );
      expect(setup.code).toBe(0);
      expect(readFileSync(join(repo, '.deepindex.toml'), 'utf8')).toContain('model_path');

      const bad = await run(['semantic', 'setup', repo, '--model', 'bogus'], repo);
      expect(bad.code).toBe(2);
      expect(bad.stderr).toMatch(/invalid --model/);

      const status = await run(['semantic', 'status', repo, '--json', '--db', join(repo, 'none.db')], repo);
      expect(status.code).toBe(0);
      // The setup above persisted a local model, so the model is available;
      // the missing index is what degrades the state.
      expect(JSON.parse(status.stdout).state).toBe('degraded');
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});
