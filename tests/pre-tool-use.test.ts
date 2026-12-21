// 0.4.0 advisory PreToolUse gate (design: docs/superpowers/specs/
// 2026-12-21-recall-surface-gate-plugin-design.md).
//
// The gate may only ever ADD context. Every case here asserts two things a
// future edit could break silently: the process exits 0 with no output when it
// has nothing useful to say, and the emitted JSON never carries a
// `permissionDecision` field, so a stale or empty index can never block a tool.

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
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

function gateResult(payload: HookPayload, repo: string, dbPath: string, gate?: string) {
  return preToolUse(payload, repo, { dbPath, gate });
}

/** The only keys this hook is allowed to emit, at any nesting depth. */
function assertAdvisoryOnly(raw: string): void {
  const parsed = JSON.parse(raw) as Record<string, unknown>;
  expect(Object.keys(parsed)).toEqual(['hookSpecificOutput']);
  const output = parsed.hookSpecificOutput as Record<string, unknown>;
  expect(Object.keys(output).sort()).toEqual(['additionalContext', 'hookEventName']);
  expect(output.hookEventName).toBe('PreToolUse');
  expect(raw).not.toContain('permissionDecision');
  expect(raw).not.toContain('deny');
  expect(raw).not.toContain('"allow"');
}

describe('pre-tool-use advisory gate', () => {
  const root = mkdtempSync(join(tmpdir(), 'deepindex-gate-'));
  const fixture = createGitFixture();
  const dbPath = join(root, 'healthy.db');
  const belowDbPath = join(root, 'below.db');
  let db: Database.Database;

  beforeAll(async () => {
    db = initDb(dbPath);
    gitIndex(db, fixture);
    await buildGraph(db, fixture);
    // The fixture scores 60; the default floor of 80 would keep the gate silent
    // for the wrong reason. A floor of 40 makes this a healthy store.
    writeFileSync(join(fixture, '.deepindex.toml'), '[health]\nrepair_below = 40\n');

    await buildGraph(initDb(belowDbPath), fixture);
    // Raise the floor above the fixture's score: now health is below it.
    writeFileSync(join(fixture, '.deepindex.toml'), '[health]\nrepair_below = 100\n');
    await new Promise((r) => setTimeout(r, 10));
    writeFileSync(join(fixture, '.deepindex.toml'), '[health]\nrepair_below = 40\n');
  });

  afterAll(() => {
    closeDb();
    rmSync(root, { recursive: true, force: true });
    rmSync(fixture, { recursive: true, force: true });
  });

  const grepPayload = (query: string, sessionId = 'session-1'): HookPayload => ({
    event: 'PreToolUse',
    sessionId,
    toolName: 'Grep',
    toolInput: { pattern: query },
  });

  it('stays silent when no store exists', () => {
    const empty = mkdtempSync(join(tmpdir(), 'deepindex-gate-empty-'));
    try {
      const r = gateResult(grepPayload('counter'), empty, join(empty, 'missing.db'));
      expect(r.ok).toBe(true);
      expect(r.message).toBe('');
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });

  it('emits counts only, in the exact hookSpecificOutput shape, for a healthy store', () => {
    const r = gateResult(grepPayload('counter'), fixture, dbPath);
    expect(r.ok).toBe(true);
    assertAdvisoryOnly(r.message);
    const output = JSON.parse(r.message).hookSpecificOutput as {
      additionalContext: string;
    };
    expect(output.additionalContext).toMatch(
      /^deepindex_recall has \d+ files, \d+ symbols, \d+ decisions? for "counter"\. Call paths available\.$/
    );
  });

  it('treats Grep, Glob and grep-like Bash input as gateable queries', () => {
    const cases: HookPayload[] = [
      { event: 'PreToolUse', sessionId: 's-grep', toolName: 'Grep', toolInput: { pattern: 'counter' } },
      { event: 'PreToolUse', sessionId: 's-glob', toolName: 'Glob', toolInput: { pattern: '*counter*' } },
      { event: 'PreToolUse', sessionId: 's-bash', toolName: 'Bash', toolInput: { command: 'rg counter src' } },
    ];
    for (const payload of cases) {
      const r = gateResult(payload, fixture, dbPath);
      expect(r.message, `${payload.toolName} must nudge`).not.toBe('');
      assertAdvisoryOnly(r.message);
    }
  });

  it('stays silent when health is below health.repair_below', () => {
    // The below-floor store was indexed while the config still said 40; raise
    // the floor for this call only, through the injected gate options' config
    // path is the repo, so rewrite it and restore.
    const toml = join(fixture, '.deepindex.toml');
    writeFileSync(toml, '[health]\nrepair_below = 100\n');
    try {
      const r = gateResult(grepPayload('counter', 's-below'), fixture, belowDbPath);
      expect(r.ok).toBe(true);
      expect(r.message).toBe('');
    } finally {
      writeFileSync(toml, '[health]\nrepair_below = 40\n');
    }
  });

  it('nudges at most once per (session, normalized query)', () => {
    const first = gateResult(grepPayload('  Counter  ', 's-repeat'), fixture, dbPath);
    expect(first.message).not.toBe('');
    const second = gateResult(grepPayload('counter', 's-repeat'), fixture, dbPath);
    expect(second.message).toBe('');
    // A different session has its own budget.
    const other = gateResult(grepPayload('counter', 's-other'), fixture, dbPath);
    expect(other.message).not.toBe('');
  });

  it('is silent for malformed payloads and empty queries', () => {
    const cases: HookPayload[] = [
      {},
      { event: 'PreToolUse' },
      { event: 'PreToolUse', sessionId: 's-mal', toolName: 'Grep' },
      { event: 'PreToolUse', sessionId: 's-mal', toolName: 'Grep', toolInput: {} },
      { event: 'PreToolUse', sessionId: 's-mal', toolName: 'Grep', toolInput: { pattern: '   ' } },
    ];
    for (const payload of cases) {
      const r = gateResult(payload, fixture, dbPath);
      expect(r.ok).toBe(true);
      expect(r.message).toBe('');
    }
  });

  it('is disabled by DEEPINDEX_GATE=off and kept by =warn', () => {
    const off = gateResult(grepPayload('counter', 's-mode'), fixture, dbPath, 'off');
    expect(off.message).toBe('');
    const warn = gateResult(grepPayload('counter', 's-mode'), fixture, dbPath, 'warn');
    expect(warn.message).not.toBe('');
    assertAdvisoryOnly(warn.message);
  });

  it('never throws: an unreadable store is silence, not a failed tool call', () => {
    const broken = join(root, 'broken.db');
    writeFileSync(broken, 'not a sqlite database');
    const r = gateResult(grepPayload('counter', 's-broken'), fixture, broken);
    expect(r.ok).toBe(true);
    expect(r.message).toBe('');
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
      const db = initDb(dbPath);
      gitIndex(db, createGitFixture());
      db.close();
      // A store without a graph is enough to prove the env switch; the hook
      // must not even reach the query.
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
      expect(existsSync(join(cwd, '.deepindex', 'gate-state.json'))).toBe(false);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
