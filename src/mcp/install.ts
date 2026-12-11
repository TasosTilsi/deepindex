// Phase 6: Additive MCP + hooks install into project config (D-08, DI-05).
// Merges, never clobbers existing settings. The MCP server entry lives in the
// project-shareable root .mcp.json (Claude Code convention, DI-05b); hooks
// stay in .claude/settings.json. Every generated command is pinned
// `npx -y deepindex@<version>` (DI-05a) so pinned-npx consumers never break
// when a bare-npx cache path rotates.

import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { npxArgs, npxCommand } from '../version.js';
import { refuseSymlinkedTarget } from '../scaffold.js';

interface HookCommand {
  type: 'command';
  command: string;
  async?: boolean;
}

interface HookGroup {
  hooks: HookCommand[];
  matcher?: string;
}

interface Settings {
  mcpServers?: Record<string, unknown>;
  hooks?: Record<string, unknown>;
}

/** Claude Code's hook config is an event -> array of groups, each group
 *  holding one or more commands. A bare command string (what this installer
 *  used to write) is not a valid settings file. */
function hookGroup(command: string, async = false): HookGroup[] {
  return [{ hooks: [{ type: 'command', command, ...(async ? { async: true } : {}) }] }];
}

/** True when the deepindex command is already registered for this event.
 *  Handles the legacy bare-string form so an old install is not duplicated. */
function hasHookCommand(value: unknown, command: string): boolean {
  if (!Array.isArray(value)) return value === command;
  return value.some((group) => {
    if (!group || typeof group !== 'object') return false;
    const hooks = (group as { hooks?: unknown }).hooks;
    if (!Array.isArray(hooks)) return false;
    return hooks.some(
      (hook) => hook && typeof hook === 'object' && (hook as { command?: unknown }).command === command
    );
  });
}

/** Normalize an event value to groups without throwing away what was there.
 *  Anything already array-shaped is kept verbatim; a legacy bare command is
 *  wrapped in the group shape Claude Code expects; other values are kept as
 *  an opaque group so no user handler is lost. */
function normalizeGroups(value: unknown): HookGroup[] {
  if (value === undefined || value === null) return [];
  if (Array.isArray(value)) return value as HookGroup[];
  if (typeof value === 'string') return hookGroup(value);
  return [value as HookGroup];
}

/** Additive merge: append our group only when this exact command is absent. */
function mergeHookEvent(
  value: unknown,
  command: string,
  async = false
): { groups: HookGroup[]; changed: boolean } {
  const groups = normalizeGroups(value);
  if (hasHookCommand(value, command)) {
    // The command was already there; normalizing a legacy string to groups is
    // still a settings change.
    return { groups, changed: !Array.isArray(value) };
  }
  groups.push(...hookGroup(command, async));
  return { groups, changed: true };
}

/** Additively install the deepindex MCP server into root .mcp.json and the
 *  hooks into .claude/settings.json. Pre-existing config is never deleted —
 *  a stale settings.json mcpServers block is left in place (notable, but
 *  removing user config would violate the additive discipline). */
export function installClaudeSettings(projectRoot: string): {
  path: string;
  mcpAdded: boolean;
  hooksAdded: boolean;
  /** True when hooks were added or rewritten; Claude Code reads hooks at
   *  startup, so the user must restart it before they take effect. */
  restartRequired: boolean;
  /** Set when the write was refused: a symbolic link, or a settings file that cannot be parsed. */
  refused?: string;
} {
  // --- MCP server → project-shareable root .mcp.json (DI-05b) ---
  mkdirSync(projectRoot, { recursive: true });
  const mcpJsonPath = join(projectRoot, '.mcp.json');
  const symlinkedMcp = refuseSymlinkedTarget(mcpJsonPath);
  const symlinkedSettings = refuseSymlinkedTarget(join(projectRoot, '.claude', 'settings.json'));
  if (symlinkedMcp || symlinkedSettings) {
    return {
      path: mcpJsonPath,
      mcpAdded: false,
      hooksAdded: false,
      restartRequired: false,
      refused: symlinkedMcp ?? symlinkedSettings ?? '',
    };
  }
  let mcp: { mcpServers?: Record<string, unknown> } = {};
  let mcpWritable = true;
  if (existsSync(mcpJsonPath)) {
    try {
      mcp = JSON.parse(readFileSync(mcpJsonPath, 'utf8')) as typeof mcp;
    } catch {
      // Unparseable .mcp.json (JSONC etc.) — never clobber; skip the entry.
      mcpWritable = false;
    }
  }
  const mcpAdded = mcpWritable && !mcp.mcpServers?.deepindex;
  if (mcpWritable) {
    mcp.mcpServers = {
      ...(mcp.mcpServers ?? {}),
      deepindex: { command: 'npx', args: npxArgs('mcp', 'serve') },
    };
    writeFileSync(mcpJsonPath, JSON.stringify(mcp, null, 2) + '\n');
  }

  // --- Hooks → .claude/settings.json (no mcpServers written here on fresh
  // installs — that entry moved to .mcp.json; pre-existing blocks untouched) ---
  const claudeDir = join(projectRoot, '.claude');
  const settingsPath = join(claudeDir, 'settings.json');
  mkdirSync(claudeDir, { recursive: true });

  let settings: Settings = {};
  if (existsSync(settingsPath)) {
    try {
      settings = JSON.parse(readFileSync(settingsPath, 'utf8')) as Settings;
    } catch {
      // This used to reset to `{}` and write, which replaced the whole file — every hook and
      // setting the user had — with deepindex's four hooks. `deepindex install` got the guard;
      // this writer, reached by `mcp install` and by the harness installer, did not.
      return {
        path: settingsPath,
        mcpAdded: false,
        hooksAdded: false,
        restartRequired: false,
        refused: `${settingsPath} is not valid JSON (JSONC or comments?). Refusing to replace it — fix or remove the file, then re-run.`,
      };
    }
  }

  const hookSpecs: Array<{ event: string; command: string; async?: boolean }> = [
    { event: 'SessionStart', command: npxCommand('hook', 'session-start') },
    { event: 'UserPromptSubmit', command: npxCommand('hook', 'user-prompt-submit') },
    { event: 'PostToolUse', command: npxCommand('hook', 'post-tool-use') },
    // SessionEnd runs while the session is shutting down; async keeps it from
    // blocking Claude Code's exit path.
    { event: 'SessionEnd', command: npxCommand('hook', 'session-end'), async: true },
  ];
  const mergedHooks: Record<string, unknown> = { ...(settings.hooks ?? {}) };
  let hooksChanged = false;
  for (const spec of hookSpecs) {
    const merged = mergeHookEvent(mergedHooks[spec.event], spec.command, spec.async);
    mergedHooks[spec.event] = merged.groups;
    if (merged.changed) hooksChanged = true;
  }
  settings.hooks = mergedHooks;

  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  return { path: settingsPath, mcpAdded, hooksAdded: hooksChanged, restartRequired: hooksChanged };
}