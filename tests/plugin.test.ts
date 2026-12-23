// 0.4.0 Claude Code plugin packaging. The plugin must stay a second surface over
// the same pinned commands `deepindex install` writes, never a fork of them:
// every hook command here is compared against what install.ts generates, and the
// manifest version against package.json.

import { describe, it, expect } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { installClaudeSettings } from '../src/mcp/install.js';

const ROOT = process.cwd();
const VERSION = (JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8')) as { version: string })
  .version;

interface HookEntry {
  type?: string;
  command?: string;
  async?: boolean;
  if?: string;
}
interface HookGroup {
  hooks: HookEntry[];
  matcher?: string;
}
interface HooksFile {
  hooks: Record<string, HookGroup[]>;
}

function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, 'utf8')) as T;
}

/** The hooks settings `deepindex install` writes for Claude Code, as written. */
function installedHooks(): HooksFile['hooks'] {
  const dir = mkdtempSync(join(tmpdir(), 'deepindex-plugin-parity-'));
  try {
    installClaudeSettings(dir);
    return readJson<HooksFile>(join(dir, '.claude', 'settings.json')).hooks;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function deepindexCommands(groups: readonly HookGroup[]): string[] {
  return groups
    .flatMap((group) => group.hooks)
    .filter((hook) => /^npx -y deepindex@/.test(hook.command ?? ''))
    .map((hook) => hook.command ?? '');
}

describe('Claude Code plugin packaging', () => {
  it('ships a marketplace that points at the plugin directory', () => {
    const path = join(ROOT, '.claude-plugin', 'marketplace.json');
    expect(existsSync(path)).toBe(true);
    const market = readJson<{
      name: string;
      owner: { name: string };
      plugins: Array<{ name: string; source: string }>;
    }>(path);
    expect(market.name).toBe('deepindex');
    expect(market.owner.name.trim().length).toBeGreaterThan(0);
    expect(market.plugins).toHaveLength(1);
    expect(market.plugins[0].name).toBe('deepindex');
    expect(market.plugins[0].source).toBe('./plugin');
  });

  it('declares the manifest with a pinned version matching package.json', () => {
    const path = join(ROOT, 'plugin', '.claude-plugin', 'plugin.json');
    expect(existsSync(path)).toBe(true);
    const manifest = readJson<{
      name: string;
      version: string;
      description: string;
      author: { name: string };
    }>(path);
    expect(manifest.name).toBe('deepindex');
    expect(manifest.version).toBe(VERSION);
    expect(manifest.description.length).toBeGreaterThan(0);
    expect(manifest.author.name.trim().length).toBeGreaterThan(0);
    // Default-location components must not be re-declared: the manifest merges
    // an explicit `hooks`/`mcpServers` path with hooks/hooks.json and .mcp.json,
    // which would register the same handler twice.
    const undeclared = manifest as unknown as Record<string, unknown>;
    expect(undeclared.hooks).toBeUndefined();
    expect(undeclared.mcpServers).toBeUndefined();
  });

  it('registers the MCP server with the same pinned npx command as install.ts', () => {
    const path = join(ROOT, 'plugin', '.mcp.json');
    expect(existsSync(path)).toBe(true);
    const mcp = readJson<{
      mcpServers: Record<string, { command: string; args: string[] }>;
    }>(path);
    expect(mcp.mcpServers.deepindex.command).toBe('npx');
    expect(mcp.mcpServers.deepindex.args).toEqual(['-y', `deepindex@${VERSION}`, 'mcp', 'serve']);
  });

  it('ships exactly the surviving hooks, with commands identical to install.ts', () => {
    const path = join(ROOT, 'plugin', 'hooks', 'hooks.json');
    expect(existsSync(path)).toBe(true);
    const pluginHooks = readJson<HooksFile>(path).hooks;
    const installed = installedHooks();

    const pluginEvents = Object.keys(pluginHooks).sort();
    expect(pluginEvents).toEqual([
      'PreToolUse',
      'SessionEnd',
      'SessionStart',
      'UserPromptSubmit',
    ]);
    expect(pluginHooks.PostToolUse).toBeUndefined();

    for (const event of pluginEvents) {
      const pluginGroup = pluginHooks[event];
      const installedGroup = installed[event];
      expect(installedGroup, `${event} must be written by install.ts too`).toBeDefined();
      expect(deepindexCommands(pluginGroup!).sort()).toEqual(
        deepindexCommands(installedGroup!).sort()
      );
    }

    // Shape parity, not just command text: matchers and `if` filters too.
    expect(pluginHooks.PreToolUse?.map((group) => group.matcher)).toEqual(
      installed.PreToolUse.map((group) => group.matcher)
    );
    expect(
      pluginHooks.PreToolUse?.flatMap((group) => group.hooks).map((hook) => hook.if)
    ).toEqual(installed.PreToolUse.flatMap((group) => group.hooks).map((hook) => hook.if));
    expect(pluginHooks.SessionEnd?.[0]?.hooks[0]?.async).toBe(true);
  });

  it('ships a skill that points at deepindex_recall before the first search', () => {
    const path = join(ROOT, 'plugin', 'skills', 'deepindex', 'SKILL.md');
    expect(existsSync(path)).toBe(true);
    const body = readFileSync(path, 'utf8');
    expect(body).toMatch(/^---\nname: deepindex\n/m);
    expect(body).toContain('deepindex_recall');
    expect(body).toMatch(/before (your )?first (search|grep)/i);
    // The skill hardcodes the npx version, so it must be the version being released:
    // a bump that skips this file shipped a command pinning an older package.
    const pins = [...body.matchAll(/deepindex@(\d+\.\d+\.\d+)/g)].map((match) => match[1]);
    expect(pins.length).toBeGreaterThan(0);
    for (const pin of pins) expect(pin).toBe(VERSION);
  });
});
