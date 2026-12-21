import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync, appendFileSync, symlinkSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { initDb, closeDb } from '../src/graph/db.js';
import { buildGraph } from '../src/graph/build.js';
import { gitIndex } from '../src/git/indexer.js';
import { sessionStart } from '../src/hooks/session-start.js';
import { userPromptSubmit } from '../src/hooks/user-prompt-submit.js';
import { postToolUse } from '../src/hooks/post-tool-use.js';
import { sessionEnd } from '../src/hooks/session-end.js';
import { parseHookPayload } from '../src/hooks/payload.js';
import { installClaudeSettings } from '../src/mcp/install.js';
import { createGitFixture } from './helpers/git-fixture.js';
import type { Embedder } from '../src/semantic/embedder.js';
import type Database from 'better-sqlite3';

function fakeEmbedder(model = 'fake'): Embedder {
  return {
    model,
    dim: 384,
    embed: async (texts) =>
      texts.map((t) => Array.from({ length: 384 }, (_, i) => ((t.length + i) % 89) / 178 - 0.25)),
  };
}

describe('hooks', () => {
  let db: Database.Database;
  let tmpDir: string;
  let dbPath: string;
  let FIXTURE: string;

  beforeAll(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'deepindex-hooks-'));
    dbPath = join(tmpDir, 'test.db');
    db = initDb(dbPath);
    FIXTURE = createGitFixture();
    gitIndex(db, FIXTURE);
    // retrieve() seeds from symbols AND files paths; the git index alone leaves
    // both empty, so build the code graph or every task returns no topFiles.
    await buildGraph(db, FIXTURE);
  });

  afterAll(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(FIXTURE, { recursive: true, force: true });
  });

  it('session-start syncs git (HOOK-01)', async () => {
    const r = await sessionStart(FIXTURE, dbPath);
    expect(r.ok).toBe(true);
    expect(r.message).toContain('git sync');
  });

  it('session-start returns error for missing repo', async () => {
    const r = await sessionStart('/nonexistent/path', dbPath);
    expect(r.ok).toBe(false);
  });

  it('user-prompt-submit emits one freshness and health line (no pointer list)', async () => {
    const r = await userPromptSubmit('counter loop', FIXTURE, dbPath);
    expect(r.ok).toBe(true);
    expect(r.message).toMatch(/^deepindex: index (?:just now|\d+[smhd]), health \d+, recall available$/);
    // The retrieval-shaped pointer list this hook used to push is gone: no
    // file paths, no entity names, no JSON.
    expect(r.message).not.toContain('topFiles');
    expect(r.message).not.toContain('src/');
    expect(r.message).not.toContain('{');
  });

  it('post-tool-use captures tool calls (HOOK-03)', () => {
    const logDir = join(tmpDir, 'log');
    const r = postToolUse('Read', 's1', logDir);
    expect(r.ok).toBe(true);
    expect(existsSync(join(logDir, 'tool-use.log'))).toBe(true);
  });

  it('session-end writes summary (HOOK-03)', () => {
    const logDir = join(tmpDir, 'log');
    const r = sessionEnd('s1', 'test summary', logDir);
    expect(r.ok).toBe(true);
    expect(readFileSync(join(logDir, 'session-s1.md'), 'utf8')).toContain('test summary');
  });

  it('installClaudeSettings is additive (D-08)', () => {
    const proj = join(tmpDir, 'proj');
    const r = installClaudeSettings(proj);
    expect(r.mcpAdded).toBe(true);
    expect(r.hooksAdded).toBe(true);
    // DI-05b: the MCP entry lives in the project-shareable root .mcp.json;
    // settings.json keeps the hooks.
    const mcp = JSON.parse(readFileSync(join(proj, '.mcp.json'), 'utf8'));
    expect(mcp.mcpServers.deepindex).toBeTruthy();
    const settings = JSON.parse(readFileSync(r.path, 'utf8'));
    expect(settings.hooks.SessionStart).toBeTruthy();
    // Second install is a no-op (additive, no clobber).
    const r2 = installClaudeSettings(proj);
    expect(r2.mcpAdded).toBe(false);
    expect(r2.hooksAdded).toBe(false);
  });

  // The installed UserPromptSubmit/PostToolUse commands pass no prompt/tool
  // argv — the data arrives on stdin, so the CLI must read it there.
  it('parses prompt and tool name from hook stdin', () => {
    expect(
      parseHookPayload(
        JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'auth', session_id: 's1' })
      )
    ).toMatchObject({ prompt: 'auth', sessionId: 's1' });
    expect(
      parseHookPayload(
        JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Read', session_id: 's1' })
      )
    ).toMatchObject({ toolName: 'Read', sessionId: 's1' });
  });

  it('uses the prompt and tool name from stdin in the installed hook commands', async () => {
    const prompt = await runHook(
      ['user-prompt-submit', '--repo', FIXTURE, '--db', dbPath],
      tmpDir,
      JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'counter loop', session_id: 's1' })
    );
    expect(prompt.code).toBe(0);
    expect(prompt.stdout.trim()).toMatch(
      /^deepindex: index (?:just now|\d+[smhd]), health \d+, recall available$/
    );

    const tool = await runHook(
      ['post-tool-use', '--repo', FIXTURE, '--db', dbPath],
      tmpDir,
      JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Read', session_id: 's1' })
    );
    expect(tool.code).toBe(0);
    expect(tool.stdout).toContain('captured tool use: Read');
  });

  // The explicit-flag guard is load-bearing for the OpenCode argv path: when a
  // flag is present the CLI must NOT let a conflicting stdin payload win.
  it('explicit --tool wins over a conflicting stdin tool_name', async () => {
    const tool = await runHook(
      ['post-tool-use', '--repo', FIXTURE, '--db', dbPath, '--tool', 'Edit'],
      tmpDir,
      JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Read', session_id: 's1' })
    );
    expect(tool.code).toBe(0);
    expect(tool.stdout).toContain('captured tool use: Edit');
    expect(tool.stdout).not.toContain('captured tool use: Read');
  });

  // The prompt hook no longer reads the task at all — it reports freshness and
  // health only — so `--task` has no observable effect to test here. The flag
  // stays accepted for the OpenCode argv path, which still passes nothing.
  it('user-prompt-submit never echoes the prompt text', async () => {
    const prompt = await runHook(
      ['user-prompt-submit', '--repo', FIXTURE, '--db', dbPath],
      tmpDir,
      JSON.stringify({ hook_event_name: 'UserPromptSubmit', prompt: 'zzz_no_such_term', session_id: 's1' })
    );
    expect(prompt.code).toBe(0);
    expect(prompt.stdout).not.toContain('zzz_no_such_term');
  });

  // `--task` stays accepted for the OpenCode argv path but is deliberately
  // unused now that the hook reports freshness only: prove it neither errors
  // nor changes the line.
  it('accepts --task and ignores it', async () => {
    const prompt = await runHook(
      ['user-prompt-submit', '--repo', FIXTURE, '--db', dbPath, '--task', 'anything at all'],
      tmpDir,
      ''
    );
    expect(prompt.code).toBe(0);
    expect(prompt.stdout.trim()).toMatch(
      /^deepindex: index (?:just now|\d+[smhd]), health \d+, recall available$/
    );
  });
});

describe('sessionStart auto-chain (HOOK-04, D-26c/D-29)', () => {
  let chainDbPath: string;
  let fixture: string;
  const tmpChain = mkdtempSync(join(tmpdir(), 'deepindex-hookchain-'));

  beforeAll(() => {
    chainDbPath = join(tmpChain, 'chain.db');
    fixture = createGitFixture();
    // REVIEW-FIX W1: the chain's embed step is gated on [semantic].enabled AND
    // a cached model — these tests prove the chain end-to-end, so the fixture
    // opts in and a model-cache marker satisfies the gate without any native
    // model (the injected loader never reaches getEmbedder's real path).
    writeFileSync(join(fixture, '.deepindex.toml'), '[semantic]\nenabled = true\n');
    const cacheDir = join(tmpChain, 'model-cache');
    mkdirSync(join(cacheDir, 'Xenova', 'all-MiniLM-L6-v2'), { recursive: true });
    process.env.DEEPINDEX_MODEL_CACHE_DIR = cacheDir;
  });

  afterAll(() => {
    delete process.env.DEEPINDEX_MODEL_CACHE_DIR;
    rmSync(tmpChain, { recursive: true, force: true });
    rmSync(fixture, { recursive: true, force: true });
  });

  // (a) Chain order git-sync → index → embed on a fresh session with an
  // injected loader (fake embedder, zero native code).
  it('chains git-sync, re-index and embed in order on a fresh session', async () => {
    const loaderModels: string[] = [];
    const r = await sessionStart(fixture, chainDbPath, {
      budgetMs: 60000,
      loader: async (m) => {
        loaderModels.push(m);
        return fakeEmbedder(m);
      },
    });
    expect(r.ok).toBe(true);
    const syncAt = r.message.indexOf('git sync');
    const indexAt = r.message.indexOf('indexed');
    const embedAt = r.message.indexOf('embedded');
    expect(syncAt).toBeGreaterThanOrEqual(0);
    expect(indexAt).toBeGreaterThan(syncAt);
    expect(embedAt).toBeGreaterThan(indexAt);
    expect(loaderModels.length).toBe(1);
    // All three stores updated by the single chain (HOOK-04 acceptance).
    const db = initDb(chainDbPath);
    try {
      const commits = db.prepare('SELECT COUNT(*) c FROM commits').get() as { c: number };
      const files = db.prepare('SELECT COUNT(*) c FROM files').get() as { c: number };
      const meta = db.prepare('SELECT COUNT(*) c FROM embeddings_meta').get() as { c: number };
      expect(commits.c).toBeGreaterThan(0);
      expect(files.c).toBeGreaterThan(0);
      expect(meta.c).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  // (b) HOOK-04 acceptance: unchanged second session NEVER loads the model —
  // the loader spy records zero calls.
  it('second unchanged session completes without loading the model', async () => {
    const loader = vi.fn(async (m: string) => fakeEmbedder(m));
    const r = await sessionStart(fixture, chainDbPath, {
      budgetMs: 60000,
      loader,
    });
    expect(r.ok).toBe(true);
    expect(r.message).toContain('embeddings up to date');
    expect(loader).toHaveBeenCalledTimes(0);
  });

  // (c) Budget expiry: budgetMs 0 defers every step — git sync, re-index and
  // embed — and ok stays true (cursor/hash guards make deferral safe).
  it('budgetMs 0 defers git sync, re-index and embed', async () => {
    const { appendFileSync } = await import('node:fs');
    appendFileSync(join(fixture, 'src', 'mul.ts'), '// budget test mutation\n');
    const loader = vi.fn(async (m: string) => fakeEmbedder(m));
    const r = await sessionStart(fixture, chainDbPath, {
      budgetMs: 0,
      loader,
    });
    expect(r.ok).toBe(true);
    expect(r.message).not.toContain('git sync:');
    expect(r.message).not.toContain('indexed ');
    expect(r.message).toContain('deferred');
    expect(loader).toHaveBeenCalledTimes(0);
  });

  // (d) RSK-4: an embedder/ONNX failure never fails the chain — ok stays
  // true, index results survive, message names the embed failure.
  it('loader failure leaves ok true and the index intact', async () => {
    const r = await sessionStart(fixture, chainDbPath, {
      budgetMs: 60000,
      loader: async () => {
        throw new Error('onnx boom');
      },
    });
    expect(r.ok).toBe(true);
    expect(r.message).toContain('git sync');
    expect(r.message).toContain('indexed');
    expect(r.message).toContain('embed failed: onnx boom');
  });
});

// REVIEW-FIX W1: sessionStart step 3 is GATED — default installs (semantic
// disabled or model uncached) pay no corpus scan and no refusal noise.
describe('hooks: auto-embed gate (REVIEW finding 1)', () => {
  const tmpDir2 = mkdtempSync(join(tmpdir(), 'deepindex-hooks-gate-'));
  const dbPath2 = join(tmpDir2, 'g.db');
  const FIXTURE2 = createGitFixture();
  // "Model uncached" must be a property of the test, not of the machine that
  // runs it. The step-3 gate keys off hasCachedModel(), which resolves
  // DEEPINDEX_MODEL_CACHE_DIR; unpinned, a developer who has run
  // `deepindex semantic setup` opens the gate, the `vi.fn()` loader (no
  // implementation) returns undefined, and the suite goes red for a local-state
  // reason. The chain describe above pins the same variable for the opposite
  // case; this pins it empty.
  let savedModelCacheDir: string | undefined;

  beforeAll(() => {
    savedModelCacheDir = process.env.DEEPINDEX_MODEL_CACHE_DIR;
    process.env.DEEPINDEX_MODEL_CACHE_DIR = join(tmpDir2, 'empty-model-cache');
  });

  afterAll(() => {
    if (savedModelCacheDir === undefined) delete process.env.DEEPINDEX_MODEL_CACHE_DIR;
    else process.env.DEEPINDEX_MODEL_CACHE_DIR = savedModelCacheDir;
    rmSync(tmpDir2, { recursive: true, force: true });
    rmSync(FIXTURE2, { recursive: true, force: true });
  });

  it('semantic disabled: hook completes without embed work and without noise', async () => {
    const r = await sessionStart(FIXTURE2, join(tmpDir2, 'a.db'));
    expect(r.ok).toBe(true);
    expect(r.message).not.toContain('embed');
    expect(r.message).not.toContain('run deepindex embed');
  });

  it('semantic enabled + model uncached: no refusal noise, still ok', async () => {
    writeFileSync(join(FIXTURE2, '.deepindex.toml'), '[semantic]\nenabled = true\n');
    const loader = vi.fn();
    const r = await sessionStart(FIXTURE2, join(tmpDir2, 'b.db'), { loader: loader as unknown as (m: string) => Promise<Embedder> });
    expect(r.ok).toBe(true);
    expect(r.message).not.toContain('embed failed');
    expect(r.message).not.toContain('run deepindex embed');
    expect(loader).not.toHaveBeenCalled();
    rmSync(join(FIXTURE2, '.deepindex.toml'));
  });
});

// Step 4 (D-06/D-29): sessionStart auto-repairs deterministically when health
// drops below [health] repair_below — no LLM client, no watcher; budget-gated
// like the other steps. Repair stages are deterministic, so nothing is
// injected: a broken import (resolved=0) drops consistency → score < the
// default threshold of 80; a fixture with repair_below = 40 scores 60 → OK.
describe('hooks: sessionStart auto-repair (step 4, D-06/D-29)', () => {
  const tmpRepair = mkdtempSync(join(tmpdir(), 'deepindex-hookrepair-'));

  afterAll(() => {
    rmSync(tmpRepair, { recursive: true, force: true });
  });

  it('health below threshold triggers deterministic repair (no LLM)', async () => {
    const fixture = createGitFixture();
    try {
      // Broken import → 1/1 imports unresolved → consistency 0, score 40.
      appendFileSync(join(fixture, 'src', 'mul.ts'), 'import { nope } from "./missing.js";\n');
      const r = await sessionStart(fixture, join(tmpRepair, 'low.db'));
      expect(r.ok).toBe(true);
      expect(r.message).toContain('auto-repair: 3 stages run');
      expect(r.message).not.toContain('llm');
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });

  it('healthy repo logs health OK and runs no repair', async () => {
    const fixture = createGitFixture();
    try {
      writeFileSync(join(fixture, '.deepindex.toml'), '[health]\nrepair_below = 40\n');
      const r = await sessionStart(fixture, join(tmpRepair, 'ok.db'));
      expect(r.ok).toBe(true);
      expect(r.message).toContain('health OK (score 60 >= threshold 40)');
      expect(r.message).not.toContain('auto-repair');
    } finally {
      rmSync(fixture, { recursive: true, force: true });
    }
  });
});

// Claude Code delivers hook context on stdin as JSON; SessionEnd used to
// ignore it and write session-unknown.md for every real session.
function runHook(
  args: string[],
  cwd: string,
  input: string
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    const tsxBin = resolve(process.cwd(), 'node_modules/.bin/tsx');
    const cli = resolve(process.cwd(), 'src/cli.ts');
    const child = spawn(tsxBin, [cli, 'hook', ...args], {
      cwd,
      env: { ...process.env, DEEPINDEX_MODEL_CACHE_DIR: join(cwd, '.empty-model-cache') },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('close', (code) => resolveRun({ code, stdout, stderr }));
    child.on('error', (err) => resolveRun({ code: -1, stdout, stderr: stderr + '\n' + err.message }));
    // A spawn/exit race can make the stdin write fail with EPIPE; that must not
    // become an unhandled error in the test process.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

describe('hook stdin payload', () => {
  it('maps Claude Code snake_case fields to the hook payload', () => {
    expect(parseHookPayload('{"session_id":"abc","hook_event_name":"SessionEnd"}')).toEqual({
      sessionId: 'abc',
      event: 'SessionEnd',
    });
  });

  it('is defensive: empty, malformed or non-object JSON is an empty payload', () => {
    expect(parseHookPayload('')).toEqual({});
    expect(parseHookPayload('not json')).toEqual({});
    expect(parseHookPayload('null')).toEqual({});
    expect(parseHookPayload('[]')).toEqual({});
  });

  it('session-end records the real session id from stdin', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'deepindex-hook-stdin-'));
    try {
      const r = await runHook(
        ['session-end'],
        cwd,
        '{"session_id":"abc","hook_event_name":"SessionEnd","summary":"did work"}'
      );
      expect(r.code).toBe(0);
      expect(existsSync(join(cwd, '.deepindex', 'session-abc.md'))).toBe(true);
      expect(existsSync(join(cwd, '.deepindex', 'session-unknown.md'))).toBe(false);
      expect(readFileSync(join(cwd, '.deepindex', 'session-abc.md'), 'utf8')).toContain('did work');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('session-end is a no-op with empty or invalid stdin', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'deepindex-hook-empty-'));
    const invalid = mkdtempSync(join(tmpdir(), 'deepindex-hook-invalid-'));
    try {
      const a = await runHook(['session-end'], empty, '');
      expect(a.code).toBe(0);
      expect(existsSync(join(empty, '.deepindex'))).toBe(false);

      const b = await runHook(['session-end'], invalid, '{"session_id":');
      expect(b.code).toBe(0);
      expect(existsSync(join(invalid, '.deepindex'))).toBe(false);
    } finally {
      rmSync(empty, { recursive: true, force: true });
      rmSync(invalid, { recursive: true, force: true });
    }
  });

  it('session-end still honours --session when there is no stdin payload', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'deepindex-hook-flag-'));
    try {
      const r = await runHook(['session-end', '--session', 'flag-id', '--summary', 'from flag'], cwd, '');
      expect(r.code).toBe(0);
      expect(existsSync(join(cwd, '.deepindex', 'session-flag-id.md'))).toBe(true);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('post-tool-use reads the stdin session id even when --tool is present', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'deepindex-hook-toolsession-'));
    try {
      const r = await runHook(
        ['post-tool-use', '--tool', 'Edit'],
        cwd,
        '{"session_id":"stdin-session","hook_event_name":"PostToolUse"}'
      );
      expect(r.code).toBe(0);
      const log = readFileSync(join(cwd, '.deepindex', 'tool-use.log'), 'utf8').trim();
      expect(JSON.parse(log)).toMatchObject({ sessionId: 'stdin-session', tool: 'Edit' });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('refuses to append through a symlinked tool-use.log', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'deepindex-hook-symlink-'));
    const outside = join(tmpdir(), `deepindex-hook-victim-${Date.now()}.log`);
    try {
      writeFileSync(outside, 'ORIGINAL\n');
      mkdirSync(join(cwd, '.deepindex'), { recursive: true });
      symlinkSync(outside, join(cwd, '.deepindex', 'tool-use.log'));

      const r = await runHook(
        ['post-tool-use', '--tool', 'Edit'],
        cwd,
        '{"session_id":"s1","hook_event_name":"PostToolUse"}'
      );

      expect(r.code).not.toBe(0);
      expect(r.stderr).toMatch(/symbolic link|refus/i);
      expect(readFileSync(outside, 'utf8')).toBe('ORIGINAL\n');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
      rmSync(outside, { force: true });
    }
  });

  it('sanitizes a session id so it cannot escape the log directory', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'deepindex-hook-traversal-'));
    try {
      const r = await runHook(
        ['session-end'],
        cwd,
        '{"session_id":"x/../../README","hook_event_name":"SessionEnd","summary":"work"}'
      );
      expect(r.code).toBe(0);
      expect(existsSync(join(cwd, 'README.md'))).toBe(false);
      expect(existsSync(join(cwd, '.deepindex', 'session-README.md'))).toBe(true);
      const entries = readdirSync(join(cwd, '.deepindex'));
      expect(entries).toEqual(['session-README.md']);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
