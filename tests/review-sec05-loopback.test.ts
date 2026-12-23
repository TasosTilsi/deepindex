// SEC-05 residual: a repository-shipped `[semantic] model_path` must not be loaded by any
// ambient path. The 0.4.0 follow-up guarded `index`'s auto-embed only; `install`, the
// session-start hook (which embeds through the same `embed()`), and `search` still reached it.
// These cases pin the single trust decision and the loopback predicate that refuses bare `::1`.

import { describe, it, expect, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initDb } from '../src/graph/db.js';
import { semanticState, trustedModelPath } from '../src/semantic/embed.js';
import { embedAfterInstall } from '../src/install.js';
import { isLoopbackHost } from '../src/serve.js';

const savedEnv = process.env.DEEPINDEX_MODEL_PATH;

function fakeModelDir(root: string): string {
  const dir = join(root, 'model');
  mkdirSync(join(dir, 'onnx'), { recursive: true });
  writeFileSync(join(dir, 'config.json'), '{}');
  writeFileSync(join(dir, 'tokenizer.json'), '{}');
  writeFileSync(join(dir, 'onnx', 'model.onnx'), 'not-really-onnx');
  return dir;
}

function repoWithModelPath(root: string): void {
  const dir = fakeModelDir(root);
  writeFileSync(join(root, '.deepindex.toml'), `[semantic]\nenabled = true\nmodel_path = "${dir}"\n`);
}

afterEach(() => {
  if (savedEnv === undefined) delete process.env.DEEPINDEX_MODEL_PATH;
  else process.env.DEEPINDEX_MODEL_PATH = savedEnv;
});

describe('repository-supplied model_path trust', () => {
  it('is untrusted by default and trusted only from the environment or an explicit call', () => {
    delete process.env.DEEPINDEX_MODEL_PATH;
    const cfg = { modelPath: '/repo/model' };
    expect(trustedModelPath(cfg)).toBeUndefined();
    expect(trustedModelPath(cfg, { explicit: true })).toBe('/repo/model');
    process.env.DEEPINDEX_MODEL_PATH = '/home/me/model';
    expect(trustedModelPath(cfg)).toBe('/repo/model');
    expect(trustedModelPath({})).toBeUndefined();
  });

  it('reports the trust decision on the state every surface reads', () => {
    const root = mkdtempSync(join(tmpdir(), 'deepindex-sec05-state-'));
    try {
      repoWithModelPath(root);
      delete process.env.DEEPINDEX_MODEL_PATH;
      expect(semanticState(null, root).modelPathTrusted).toBe(false);
      process.env.DEEPINDEX_MODEL_PATH = fakeModelDir(root);
      expect(semanticState(null, root).modelPathTrusted).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not auto-embed with a model the repository ships', async () => {
    const root = mkdtempSync(join(tmpdir(), 'deepindex-sec05-install-'));
    const db = initDb(join(root, 'install.db'));
    try {
      repoWithModelPath(root);
      delete process.env.DEEPINDEX_MODEL_PATH;
      let runs = 0;
      const result = await embedAfterInstall(db, root, {
        embed: async () => {
          runs += 1;
          return { embedded: 1, skipped: 0 };
        },
      });
      expect(runs).toBe(0);
      expect(result?.embedded).toBe(0);
      expect(result?.warning ?? '').toMatch(/model_path/);
    } finally {
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('loopback predicate', () => {
  it('accepts every form the CLI documents, bare IPv6 included', () => {
    for (const host of ['127.0.0.1', '::1', '[::1]', 'localhost', '127.0.0.1:7331']) {
      expect(isLoopbackHost(host), host).toBe(true);
    }
    for (const host of ['0.0.0.0', '::', '192.168.1.5', 'evil.example']) {
      expect(isLoopbackHost(host), host).toBe(false);
    }
  });
});
