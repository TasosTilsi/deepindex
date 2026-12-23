import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, existsSync, writeFileSync, readFileSync, mkdirSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createServer } from 'node:net';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import Database from 'better-sqlite3';
import { waitFor } from './helpers/wait.js';

const FIXTURE = resolve(process.cwd(), 'fixtures/sample-repo');
// The suite must not inherit a developer's model cache: with semantic on by
// default, `index` would auto-embed and a cached model would change search's
// mode decision (and load native code in CI).
const EMPTY_MODEL_CACHE = mkdtempSync(join(tmpdir(), 'deepindex-cli-model-cache-'));
afterAll(() => rmSync(EMPTY_MODEL_CACHE, { recursive: true, force: true }));
// A fixed port collides with whatever else is listening (another checkout of this suite, a local
// dev server). Ask the OS for a free one at import time instead — serve.test.ts already uses port 0.
const SERVE_PORT = (() => {
  const probe = createServer();
  probe.listen(0);
  const address = probe.address();
  const port = typeof address === 'object' && address ? address.port : 17331;
  probe.close();
  return port;
})();

function run(
  args: string[],
  opts: { cwd?: string; env?: NodeJS.ProcessEnv } = {}
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    // Use the absolute tsx binary so we can spawn from any cwd (avoids
    // pnpm's ERR_PNPM_RECURSIVE_EXEC_NO_PACKAGE in tmpdirs without a
    // package.json). The CLI path is absolute too, so a temp cwd works.
    const tsxBin = resolve(process.cwd(), 'node_modules/.bin/tsx');
    const cliPath = resolve(process.cwd(), 'src/cli.ts');
    const child = spawn(tsxBin, [cliPath, ...args], {
      cwd: opts.cwd ?? process.cwd(),
      env: {
        ...process.env,
        DEEPINDEX_MODEL_CACHE_DIR: EMPTY_MODEL_CACHE,
        DEEPINDEX_MODEL_PATH: '',
        ...(opts.env ?? {}),
      },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('close', (code) => resolveRun({ code, stdout, stderr }));
    child.on('error', (err) => resolveRun({ code: -1, stdout, stderr: stderr + '\n' + err.message }));
  });
}

describe('cli', { timeout: 30_000 }, () => {
  let dir: string;
  let dbPath: string;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'deepindex-cli-'));
    dbPath = join(dir, 'test.db');
  });

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('index indexes the fixture and writes the db', async () => {
    const r = await run(['index', FIXTURE, '--db', dbPath]);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/indexed/);
    expect(r.stdout).toMatch(/\d+ files/);
    expect(existsSync(dbPath)).toBe(true);
  });

  it('index prints a progress line to stdout before the final stats', async () => {
    const r = await run(['index', FIXTURE, '--db', dbPath]);
    expect(r.code).toBe(0);
    // Progress first (long verb must signal life early), stats after.
    expect(r.stdout.indexOf('indexing')).toBeGreaterThanOrEqual(0);
    expect(r.stdout).toMatch(/indexing .* \.\.\./);
  });

  // DI-07: `index` on a directory that exists but is NOT a git repo must
  // warn loudly on stderr (the knowledge-graph layer silently degrades
  // today, which integrators misread) — while still exiting 0 (degradation,
  // not failure).
  it('index --no-embed skips the embedding step explicitly', async () => {
    const plain = join(dir, 'noembed-repo');
    mkdirSync(plain, { recursive: true });
    writeFileSync(join(plain, 'a.ts'), 'export const a = 1;\n');
    const r = await run(['index', plain, '--db', join(dir, 'noembed.db'), '--no-embed']);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('embedding skipped (--no-embed)');
  });

  it('index advertises the embedding switches', async () => {
    const help = await run(['index', '--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('--no-embed');
    expect(help.stdout).toContain('--embed');
  });

  it('index on a non-git directory warns on stderr and still exits 0 (DI-07)', async () => {
    const plain = join(dir, 'plain-repo');
    mkdirSync(plain, { recursive: true });
    writeFileSync(join(plain, 'a.ts'), 'export const a = 1;\n');
    const r = await run(['index', plain, '--db', join(dir, 'plain.db')]);
    expect(r.code).toBe(0);
    expect(r.stderr).toMatch(/not a git repository/i);
    expect(r.stderr).toMatch(/knowledge[- ]graph/i);
  });

  // PR #26 review, finding F3: the warning was keyed on `existsSync(<repo>/.git)`, so
  // indexing a subdirectory of a git repository claimed the git layer was skipped while
  // the git indexer ran normally (217 entities written on the fixture). The check must ask
  // git, not look for a `.git` entry.
  it('indexing a subdirectory of a git repository does not claim the git layer is skipped', async () => {
    const repo = join(dir, 'git-parent');
    const sub = join(repo, 'packages', 'app');
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, 'a.ts'), 'export const a = 1;\n');
    execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'ignore' });

    const r = await run(['index', sub, '--db', join(dir, 'sub.db')]);
    expect(r.code).toBe(0);
    expect(r.stderr).not.toMatch(/not a git repository/i);
    expect(r.stderr).not.toMatch(/knowledge[- ]graph layer skipped/i);
  });

  it('bare invocation prints help to stdout and exits 0', async () => {
    const r = await run([]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('Usage: deepindex');
  });

  it('--version prints the package.json version', async () => {
    const pkg = JSON.parse(
      readFileSync(resolve(process.cwd(), 'package.json'), 'utf8')
    ) as { version: string };
    const r = await run(['--version']);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe(pkg.version);
  });

  it('unknown command errors on stderr with exit 1 (not help-swallowed)', async () => {
    const r = await run(['bogus']);
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/unknown command/);
    expect(r.stdout).not.toContain('Usage: deepindex');
  });

  it('health emits JSON health after a build', async () => {
    // First build (idempotent if a parallel test already ran).
    await run(['index', FIXTURE, '--db', dbPath]);
    const r = await run(['health', FIXTURE, '--db', dbPath]);
    expect([0, 1]).toContain(r.code);
    const parsed = JSON.parse(r.stdout.trim()) as { score?: number; dimensions?: unknown; issues?: unknown };
    expect(parsed).toHaveProperty('score');
    expect(parsed).toHaveProperty('dimensions');
    expect(parsed).toHaveProperty('issues');
  });

  it('repair prints before:/after: labels after a build', async () => {
    await run(['index', FIXTURE, '--db', dbPath]);
    const r = await run(['repair', FIXTURE, '--db', dbPath]);
    expect([0, 1]).toContain(r.code);
    expect(r.stdout).toContain('before:');
    expect(r.stdout).toContain('after:');
  });

  it('retrieve prints a top file path for the "auth" query', async () => {
    await run(['index', FIXTURE, '--db', dbPath]);
    const r = await run(['retrieve', 'auth', '--db', dbPath, '--top-k', '5']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/\.ts/);
  });

  it.skipIf(process.env.CTX_TEST_SKIP_SERVE === '1')(
    'serve responds to POST /context with the AdapterResult JSON',
    async () => {
      await run(['index', FIXTURE, '--db', dbPath]);
      const tsxBin = resolve(process.cwd(), 'node_modules/.bin/tsx');
      const child: ChildProcess = spawn(
        tsxBin,
        ['src/cli.ts', 'serve', '--port', String(SERVE_PORT), '--db', dbPath],
        { cwd: process.cwd() }
      );
      try {
        // Readiness is the server answering, not a stdout line: poll the real
        // health endpoint, so a socket that is listening but cannot serve fails
        // here with the condition that was awaited rather than on the first
        // request.
        await waitFor(
          async () => {
            if (child.exitCode !== null) {
              throw new Error(`serve child exited early with code=${child.exitCode}`);
            }
            try {
              const probe = await fetch(`http://127.0.0.1:${SERVE_PORT}/api/health`);
              return probe.ok;
            } catch {
              return false;
            }
          },
          { timeoutMs: 5000, description: 'serve health endpoint' }
        );

        const res = await fetch(`http://127.0.0.1:${SERVE_PORT}/context`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ task: 'auth', repoPath: FIXTURE }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { topFiles?: unknown; neighborhood?: unknown; health?: unknown };
        expect(body).toHaveProperty('topFiles');
        expect(body).toHaveProperty('neighborhood');
        expect(body).toHaveProperty('health');
        expect(Array.isArray(body.topFiles)).toBe(true);
        expect(Array.isArray(body.neighborhood)).toBe(true);
      } finally {
        child.kill('SIGTERM');
        // Poll for the exit instead of sleeping a fixed 1500 ms; timing out is
        // not a test failure here, it just ends the graceful-shutdown wait.
        await waitFor(
          () => child.exitCode !== null || child.signalCode !== null,
          { timeoutMs: 1500, description: 'serve child exit' }
        ).catch(() => {});
      }
    }
  );

  it('build-graph prints a data-flow projection summary after a build', async () => {
    await run(['index', FIXTURE, '--db', dbPath]);
    const r = await run(['build-graph', '--db', dbPath]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('Data-flow graph:');
  });

  it('build-graph --json emits a valid projection JSON object', async () => {
    await run(['index', FIXTURE, '--db', dbPath]);
    const r = await run(['build-graph', '--db', dbPath, '--json']);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout.trim()) as Record<string, unknown>;
    expect(parsed).toHaveProperty('tableCount');
    expect(parsed).toHaveProperty('queryCount');
    expect(parsed).toHaveProperty('serviceCount');
    expect(parsed).toHaveProperty('queriesWithoutTables');
    expect(parsed).toHaveProperty('filesWithSqlNoService');
  });

  it('watch prints "invalidated: <relpath>" and exits 0 on SIGTERM', async () => {
    const watchDir = mkdtempSync(join(tmpdir(), 'deepindex-cli-watch-'));
    const watchDb = join(watchDir, 'watch.db');
    try {
      const tsxBin = resolve(process.cwd(), 'node_modules/.bin/tsx');
      const cliPath = resolve(process.cwd(), 'src/cli.ts');
      const child: ChildProcess = spawn(
        tsxBin,
        [cliPath, 'watch', '--db', watchDb, '--debounce', '100'],
        { cwd: watchDir }
      );

      let stdout = '';
      child.stdout?.on('data', (d) => (stdout += d.toString()));
      try {
        // Ready when chokidar's initial scan has finished ("watching") and the
        // process is still alive.
        await waitFor(
          () => {
            if (child.exitCode !== null) {
              throw new Error(`watch child exited early with code=${child.exitCode}`);
            }
            return stdout.includes('watching');
          },
          { timeoutMs: 5000, description: 'watch ready' }
        );
        writeFileSync(join(watchDir, 'f.ts'), 'export const a = 1;\n');
        // Don't sleep through the debounce: wait for the event itself.
        await waitFor(() => stdout.includes('invalidated: f.ts'), {
          timeoutMs: 5000,
          description: 'watcher invalidated f.ts',
        });
        // The watcher is rooted at watchDir, so "invalidated: f.ts" is the
        // expected path (D-04).
        expect(stdout).toContain('invalidated: f.ts');
      } finally {
        child.kill('SIGTERM');
        const exitCode: number | null = await new Promise((r) => {
          child.once('exit', (code) => r(code));
          setTimeout(() => r(null), 3000);
        });
        expect(exitCode).toBe(0);
      }
    } finally {
      rmSync(watchDir, { recursive: true, force: true });
    }
  });
});

// Documented exit codes, exercised through the real CLI. Usage errors,
// unknown/ambiguous symbols and missing prerequisites exit 2; success exits 0.
describe('cli documented exit codes', { timeout: 60_000 }, () => {
  let dir: string;
  let indexedDb: string;

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'deepindex-cli-exit-'));
    indexedDb = join(dir, 'indexed.db');
    // Build once so index-dependent checks are about the flag, not a missing DB.
    const indexed = await run(['index', FIXTURE, '--db', indexedDb]);
    expect(indexed.code).toBe(0);
    // The checkout's fixture has no .git history, so seed the entity that the lexical
    // search assertions read. This keeps the test independent of a local fixture's git state.
    const seed = new Database(indexedDb);
    seed
      .prepare(
        `INSERT INTO entities (id, type, name, content)
         VALUES ('e-cli-seed', 'concept', 'auth search seed', 'seeded for lexical search')`
      )
      .run();
    seed.close();
  }, 60_000);

  afterAll(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('index on a missing repository exits 2', async () => {
    const r = await run(['index', join(dir, 'does-not-exist'), '--db', join(dir, 'x.db')]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/repository not found/);
  });

  it('retrieve with a bad --top-k exits 2', async () => {
    const r = await run(['retrieve', 'auth', '--db', indexedDb, '--top-k', '0']);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/invalid --top-k/);
  });

  it('search with a bad --limit exits 2', async () => {
    const r = await run(['search', 'auth', '--db', indexedDb, '--limit', '0']);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/invalid --limit/);
  });

  it('search --mode is rejected with a migration hint', async () => {
    const r = await run(['search', 'auth', '--db', indexedDb, '--mode', 'bogus']);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/--mode was removed/);
    expect(r.stderr).toMatch(/--lexical/);
  });

  it('embed --fetch-model is rejected with the setup migration hint', async () => {
    const r = await run(['embed', FIXTURE, '--fetch-model', '--db', indexedDb]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/--fetch-model was removed/);
    expect(r.stderr).toMatch(/deepindex semantic setup/);
  });

  it('search --semantic is rejected with a migration hint', async () => {
    const r = await run(['search', 'auth', '--db', indexedDb, '--semantic']);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/--semantic was removed/);
    expect(r.stderr).toMatch(/hybrid by default/);
  });

  it('search --lexical returns the lexical page', async () => {
    const r = await run(['search', 'auth', '--db', indexedDb, '--lexical']);
    expect(r.code).toBe(0);
    expect(r.stdout).toMatch(/\[.*\].*\(rank /);
  });

  it('search defaults to the lexical fallback when vectors are absent', async () => {
    const r = await run(['search', 'auth', '--db', indexedDb, '--json']);
    expect(r.code).toBe(0);
    const parsed = JSON.parse(r.stdout) as { mode: string; degraded: boolean; results: unknown[] };
    expect(parsed.mode).toBe('lexical');
    expect(parsed.degraded).toBe(true);
    expect(parsed.results.length).toBeGreaterThan(0);
  });

  it('install with an unknown --harness exits 2', async () => {
    const target = mkdtempSync(join(tmpdir(), 'deepindex-cli-install-'));
    try {
      const r = await run(['install', '--harness', 'bogus', '--no-index'], { cwd: target });
      expect(r.code).toBe(2);
      expect(r.stderr).toMatch(/unknown harness/);
    } finally {
      rmSync(target, { recursive: true, force: true });
    }
  });

  it('mcp install exits 1 and reports the refusal instead of claiming success', async () => {
    const target = mkdtempSync(join(tmpdir(), 'deepindex-cli-mcp-install-'));
    const outside = mkdtempSync(join(tmpdir(), 'deepindex-cli-mcp-outside-'));
    try {
      // `.claude` is planted as a link out of the repository, so the settings write is refused.
      // The command used to print "installed" and exit 0 anyway.
      symlinkSync(outside, join(target, '.claude'));

      const r = await run(['mcp', 'install'], { cwd: target });
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(/symbolic link|refus/i);
      expect(r.stdout).not.toMatch(/installed/);
      expect(existsSync(join(outside, 'settings.json'))).toBe(false);
    } finally {
      rmSync(target, { recursive: true, force: true });
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('install exits 1 when a harness installer refuses a planted symlink', async () => {
    const target = mkdtempSync(join(tmpdir(), 'deepindex-cli-install-refused-'));
    const outside = join(tmpdir(), `deepindex-cli-install-victim-${Date.now()}.json`);
    try {
      writeFileSync(outside, 'ORIGINAL\n');
      // A symlinked .mcp.json is refused by installHarness; the CLI used to
      // report the refusal and still exit 0.
      symlinkSync(outside, join(target, '.mcp.json'));

      const r = await run(['install', '--harness', 'claude-code', '--no-index'], { cwd: target });
      expect(r.code).toBe(1);
      expect(r.stderr).toMatch(/symbolic link|refus/i);
      expect(r.stdout).not.toMatch(/installed Claude Code/);
      expect(readFileSync(outside, 'utf8')).toBe('ORIGINAL\n');
    } finally {
      rmSync(target, { recursive: true, force: true });
      rmSync(outside, { force: true });
    }
  });

  it('serve is loopback-only and advertises no remote flag', async () => {
    const help = await run(['serve', '--help']);
    expect(help.code).toBe(0);
    expect(help.stdout).toContain('--host');
    expect(help.stdout).not.toContain('--allow-remote');
  });

  it('serve refuses a non-loopback host with an explicit error', async () => {
    const r = await run(['serve', '--host', '0.0.0.0', '-d', join(dir, 'serve-remote.db')]);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toMatch(/loopback only/i);
  });

  it('mcp serve with no index exits 2', async () => {
    const r = await run(['mcp', 'serve', '--db', join(dir, 'missing.db')]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/no index/);
  });

  it('repair, retrieve and search no-index messages point at the index verb', async () => {
    const missingDb = join(dir, 'missing.db');
    for (const args of [['repair', FIXTURE], ['retrieve', 'auth'], ['search', 'auth']]) {
      const r = await run([...args, '--db', missingDb]);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain('deepindex index <repo>');
      expect(r.stderr).not.toContain('deepindex build');
      expect(r.stderr).not.toContain('git-index');
    }
  });

  it('health prints its no-index message on stderr, not stdout', async () => {
    const r = await run(['health', FIXTURE, '--db', join(dir, 'missing-health.db')]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/no index/);
    expect(r.stdout).not.toMatch(/no index/);
  });

  it('find with an unknown query succeeds with empty output', async () => {
    const r = await run(['find', 'zzzz-no-such-symbol', '--db', indexedDb]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe('');
  });

  it('usages for an unknown symbol exits 2', async () => {
    const r = await run(['usages', 'zzzz-no-such-symbol', '--db', indexedDb]);
    expect(r.code).toBe(2);
    expect(r.stderr).toMatch(/symbol not found/);
  });
});
