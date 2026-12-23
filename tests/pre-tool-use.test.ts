// 0.4.0 advisory PreToolUse gate (design: docs/archive/superpowers/specs/
// 2026-12-21-recall-surface-gate-plugin-design.md).
//
// The gate may only ever ADD context. Every case here asserts two things a
// future edit could break silently: the process exits 0 with no output when it
// has nothing useful to say, and the emitted JSON never carries a
// `permissionDecision` field, so a stale or empty index can never block a tool.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import type Database from 'better-sqlite3';
import { initDb, closeDb } from '../src/graph/db.js';
import { buildGraph } from '../src/graph/build.js';
import { gitIndex } from '../src/git/indexer.js';
import { preToolUse } from '../src/hooks/pre-tool-use.js';
import { parseHookPayload, type HookPayload } from '../src/hooks/payload.js';
import { createGitFixture } from './helpers/git-fixture.js';
import { addFile, addSymbol, makeRefDb } from './helpers/ref-db.js';

/**
 * The only keys this hook is allowed to emit, at any nesting depth. Returns the
 * `additionalContext` so a row can assert its text too.
 */
function advisoryContext(raw: string): string {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  expect(Object.keys(parsed)).toEqual(['hookSpecificOutput']);
  const output = parsed.hookSpecificOutput as Record<string, unknown>;
  expect(Object.keys(output).sort()).toEqual(['additionalContext', 'hookEventName']);
  expect(output.hookEventName).toBe('PreToolUse');
  expect(raw).not.toContain('permissionDecision');
  expect(raw).not.toContain('deny');
  expect(raw).not.toContain('"allow"');
  return output.additionalContext as string;
}

describe('pre-tool-use advisory gate', () => {
  const root = mkdtempSync(join(tmpdir(), 'deepindex-gate-'));
  const fixture = createGitFixture();
  const dbPath = join(root, 'healthy.db');
  const belowDbPath = join(root, 'below.db');
  let db: Database.Database;

  const grepPayload = (query: string, sessionId = 'session-1'): HookPayload => ({
    event: 'PreToolUse',
    sessionId,
    toolName: 'Grep',
    toolInput: { pattern: query },
  });

  const gate = (payload: HookPayload, repo = fixture, store = dbPath, mode?: string) =>
    preToolUse(payload, repo, { dbPath: store, gate: mode });

  beforeAll(async () => {
    db = initDb(dbPath);
    gitIndex(db, fixture);
    await buildGraph(db, fixture);
    const belowDb = initDb(belowDbPath);
    await buildGraph(belowDb, fixture);
    // The fixture scores 60; the default floor of 80 would keep the gate silent
    // for the wrong reason. A floor of 40 makes this a healthy store.
    writeFileSync(join(fixture, '.deepindex.toml'), '[health]\nrepair_below = 40\n');
  });

  afterAll(() => {
    closeDb();
    rmSync(root, { recursive: true, force: true });
    rmSync(fixture, { recursive: true, force: true });
  });

  interface Scenario {
    name: string;
    run: () => { ok: boolean; message: string };
    expected: 'silent' | 'nudge';
  }

  const scenarios: Scenario[] = [
    {
      name: 'no store',
      run: () => {
        const empty = mkdtempSync(join(tmpdir(), 'deepindex-gate-empty-'));
        try {
          return gate(grepPayload('counter'), empty, join(empty, 'missing.db'));
        } finally {
          rmSync(empty, { recursive: true, force: true });
        }
      },
      expected: 'silent',
    },
    {
      name: 'healthy store',
      run: () => gate(grepPayload('counter')),
      expected: 'nudge',
    },
    {
      name: 'Glob pattern',
      run: () =>
        gate({ event: 'PreToolUse', sessionId: 's-glob', toolName: 'Glob', toolInput: { pattern: '*counter*' } }),
      expected: 'nudge',
    },
    {
      name: 'grep-like Bash command',
      run: () =>
        gate({ event: 'PreToolUse', sessionId: 's-bash', toolName: 'Bash', toolInput: { command: 'rg counter src' } }),
      expected: 'nudge',
    },
    {
      // The Bash matcher is intentionally broad; the hook itself must ignore a
      // command that is not a search, or every `cat`/`npm test` pays a lookup.
      name: 'non-search Bash command',
      run: () =>
        gate({ event: 'PreToolUse', sessionId: 's-bash-cat', toolName: 'Bash', toolInput: { command: 'cat counter.ts' } }),
      expected: 'silent',
    },
    {
      name: 'health below repair_below',
      run: () => {
        const toml = join(fixture, '.deepindex.toml');
        writeFileSync(toml, '[health]\nrepair_below = 100\n');
        try {
          return gate(grepPayload('counter', 's-below'), fixture, belowDbPath);
        } finally {
          writeFileSync(toml, '[health]\nrepair_below = 40\n');
        }
      },
      expected: 'silent',
    },
    {
      name: 'repeated query in the same session',
      run: () => {
        gate(grepPayload('  Counter  ', 's-repeat'));
        return gate(grepPayload('counter', 's-repeat'));
      },
      expected: 'silent',
    },
    {
      name: 'different session, same query',
      run: () => gate(grepPayload('counter', 's-other')),
      expected: 'nudge',
    },
    {
      name: 'empty payload',
      run: () => gate({}),
      expected: 'silent',
    },
    {
      name: 'payload without tool input',
      run: () => gate({ event: 'PreToolUse', sessionId: 's-mal', toolName: 'Grep' }),
      expected: 'silent',
    },
    {
      name: 'blank pattern',
      run: () => gate({ event: 'PreToolUse', sessionId: 's-mal', toolName: 'Grep', toolInput: { pattern: '   ' } }),
      expected: 'silent',
    },
    {
      name: 'DEEPINDEX_GATE=off',
      run: () => gate(grepPayload('counter', 's-mode'), fixture, dbPath, 'off'),
      expected: 'silent',
    },
    {
      name: 'DEEPINDEX_GATE=warn',
      run: () => gate(grepPayload('counter', 's-mode'), fixture, dbPath, 'warn'),
      expected: 'nudge',
    },
    {
      name: 'unreadable store file',
      run: () => {
        const broken = join(root, 'broken.db');
        writeFileSync(broken, 'not a sqlite database');
        return gate(grepPayload('counter', 's-broken'), fixture, broken);
      },
      expected: 'silent',
    },
  ];

  it.each(scenarios)('$name -> $expected', ({ run, expected }) => {
    const r = run();
    expect(r.ok).toBe(true);
    if (expected === 'silent') {
      expect(r.message).toBe('');
      return;
    }
    const context = advisoryContext(r.message);
    expect(context).toMatch(
      /^deepindex_recall has \d+ files, \d+ symbols, \d+ decisions? for "[^"]+"\.( Call paths available\.)?$/
    );
  });

  it('caps the nudge symbol count at what recall actually returns', () => {
    const dir = mkdtempSync(join(tmpdir(), 'deepindex-gate-cap-'));
    let store: Database.Database | undefined;
    try {
      writeFileSync(join(dir, '.deepindex.toml'), '[health]\nrepair_below = 0\n');
      const dbPath = join(dir, 'cap.db');
      store = initDb(dbPath);
      const fileId = addFile(store, 'src/big.ts');
      for (let index = 0; index < 20; index++) addSymbol(store, fileId, `big${index}`);
      const r = preToolUse(grepPayload('big', 's-cap'), dir, { dbPath });
      expect(r.message).not.toBe('');
      const context = (JSON.parse(r.message) as {
        hookSpecificOutput: { additionalContext: string };
      }).hookSpecificOutput.additionalContext;
      const claimed = Number(/has \d+ files, (\d+) symbols/.exec(context)?.[1]);
      // recall returns at most MAX_SYMBOLS declarations; the nudge must not
      // promise more than the call delivers.
      expect(claimed).toBe(12);
    } finally {
      store?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses tool_input from the hook payload', () => {
    expect(
      parseHookPayload(
        JSON.stringify({
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          session_id: 's1',
          tool_input: { command: 'rg counter src' },
        })
      )
    ).toMatchObject({ toolName: 'Bash', sessionId: 's1', toolInput: { command: 'rg counter src' } });
  });
});

/** Run the installed hook verb exactly as Claude Code does: JSON on stdin. */
function runHook(
  args: string[],
  cwd: string,
  input: string,
  env: Record<string, string> = {}
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    const tsxBin = resolve(process.cwd(), 'node_modules/.bin/tsx');
    const cli = resolve(process.cwd(), 'src/cli.ts');
    const child = spawn(tsxBin, [cli, 'hook', ...args], {
      cwd,
      env: { ...process.env, DEEPINDEX_MODEL_CACHE_DIR: join(cwd, '.empty-model-cache'), ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('close', (code) => resolveRun({ code, stdout, stderr }));
    child.on('error', (err) =>
      resolveRun({ code: -1, stdout, stderr: stderr + '\n' + err.message })
    );
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

describe('pre-tool-use CLI contract', () => {
  it('exits 0 with no output on malformed stdin', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'deepindex-gate-cli-'));
    try {
      for (const input of ['', 'not json', '{"tool_input": 7}']) {
        const r = await runHook(['pre-tool-use', '--repo', cwd], cwd, input);
        expect(r.code).toBe(0);
        expect(r.stdout.trim()).toBe('');
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('exits 0 silently when the gate is off, even with a healthy store', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'deepindex-gate-cli-off-'));
    try {
      const dbPath = join(cwd, 'indexed.db');
      const store = initDb(dbPath);
      gitIndex(store, createGitFixture());
      store.close();
      const r = await runHook(
        ['pre-tool-use', '--repo', cwd, '--db', dbPath],
        cwd,
        JSON.stringify({
          hook_event_name: 'PreToolUse',
          tool_name: 'Grep',
          session_id: 's1',
          tool_input: { pattern: 'counter' },
        }),
        { DEEPINDEX_GATE: 'off' }
      );
      expect(r.code).toBe(0);
      expect(r.stdout.trim()).toBe('');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
