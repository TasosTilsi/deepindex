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
  /** PreToolUse only: a permission-rule filter on the tool's arguments. */
  if?: string;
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

/** The Bash verbs the advisory gate narrows to. One `if` per rule: Claude Code
 *  accepts a single permission rule on a hook entry, not a list. */
const GATE_BASH_VERBS = ['grep', 'rg', 'find', 'fd'] as const;

/** 0.4.0 advisory gate: Grep|Glob directly, plus grep-like Bash narrowed by `if`.
 *  Both groups emit additionalContext only; neither can deny a tool. */
function preToolUseGroups(): HookGroup[] {
  const command = npxCommand('hook', 'pre-tool-use');
  return [
    { matcher: 'Grep|Glob', hooks: [{ type: 'command', command }] },
    {
      matcher: 'Bash',
      hooks: GATE_BASH_VERBS.map((verb) => ({
        type: 'command' as const,
        command,
        if: `Bash(${verb} *)`,
      })),
    },
  ];
}

/** True when a command is one this installer owns for the `hook` subcommand
 *  (session-start, ...), from any version. The generated command embeds the
 *  package version, so exact equality would leave the previous version's
 *  hooks behind on upgrade. */
function isDeepindexHookCommand(command: string, hook: string): boolean {
  const escapedHook = hook.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^npx\\s+-y\\s+deepindex@\\S+\\s+hook\\s+${escapedHook}(?:\\s|$)`).test(
    command.trim()
  );
}

function isDeepindexHook(entry: unknown, hook: string): boolean {
  if (!entry || typeof entry !== 'object') return false;
  const { type, command } = entry as { type?: unknown; command?: unknown };
  return type === 'command' && typeof command === 'string' && isDeepindexHookCommand(command, hook);
}

/** Remove every hook this installer owns for `hook`, including legacy
 *  bare-string groups. User hooks inside a mixed group are kept (in order),
 *  as is the group's other metadata. */
function stripDeepindexHooks(groups: HookGroup[], hook: string): HookGroup[] {
  const kept: HookGroup[] = [];
  for (const group of groups) {
    if (!group || typeof group !== 'object') {
      kept.push(group);
      continue;
    }
    const hooks = (group as { hooks?: unknown }).hooks;
    if (!Array.isArray(hooks)) {
      kept.push(group);
      continue;
    }
    const remaining = hooks.filter((entry) => !isDeepindexHook(entry, hook));
    if (remaining.length === hooks.length) {
      kept.push(group);
      continue;
    }
    if (remaining.length > 0) kept.push({ ...group, hooks: remaining });
  }
  return kept;
}

/** Normalize an event value to groups without throwing away what was there.
 *  Anything already array-shaped is kept verbatim (bare strings inside it are
 *  normalized too); a legacy bare command is wrapped in the group shape Claude
 *  Code expects; other values are kept as an opaque group so no user handler
 *  is lost. */
function normalizeGroups(value: unknown): HookGroup[] {
  if (value === undefined || value === null) return [];
  if (typeof value === 'string') return hookGroup(value);
  if (!Array.isArray(value)) return [value as HookGroup];
  return value.map((group) =>
    typeof group === 'string' ? { hooks: [{ type: 'command', command: group }] } : (group as HookGroup)
  );
}

/** Replace this installer's hooks for one event with a single fresh group.
 *  Every existing deepindex entry (any version, any shape) is removed first;
 *  user handlers keep their relative order. Reports `changed` only when the
 *  resulting config differs, so a same-version reinstall stays a no-op. */
function mergeHookEvent(
  value: unknown,
  hook: string,
  command: string,
  async = false
): { groups: HookGroup[]; changed: boolean } {
  const normalized = normalizeGroups(value);
  const preserved = stripDeepindexHooks(normalized, hook);
  const groups = [...preserved, ...hookGroup(command, async)];
  const changed = JSON.stringify(groups) !== JSON.stringify(normalized);
  return { groups, changed };
}

/** Replace this installer's PreToolUse handlers (which may be one group or, on
 *  0.4.0, two) with the current gate groups, keeping user handlers in order. */
function mergePreToolUse(value: unknown): { groups: HookGroup[]; changed: boolean } {
  const normalized = normalizeGroups(value);
  const preserved = stripDeepindexHooks(normalized, 'pre-tool-use');
  const groups = [...preserved, ...preToolUseGroups()];
  return { groups, changed: JSON.stringify(groups) !== JSON.stringify(normalized) };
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
  // --- Validate BOTH files before writing either one ---
  // The settings write can refuse (unparseable JSONC), and it used to happen after
  // `.mcp.json` had already been written, leaving a partial install behind. Parse
  // both up front: a refusal must write nothing.
  mkdirSync(projectRoot, { recursive: true });
  const mcpJsonPath = join(projectRoot, '.mcp.json');
  const claudeDir = join(projectRoot, '.claude');
  const settingsPath = join(claudeDir, 'settings.json');
  const symlinkedMcp = refuseSymlinkedTarget(mcpJsonPath, projectRoot);
  const symlinkedSettings = refuseSymlinkedTarget(settingsPath, projectRoot);
  if (symlinkedMcp || symlinkedSettings) {
    return {
      path: mcpJsonPath,
      mcpAdded: false,
      hooksAdded: false,
      restartRequired: false,
      refused: symlinkedMcp ?? symlinkedSettings ?? '',
    };
  }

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
  mkdirSync(claudeDir, { recursive: true });

  const hookSpecs: Array<{ event: string; hook: string; command: string; async?: boolean }> = [
    { event: 'SessionStart', hook: 'session-start', command: npxCommand('hook', 'session-start') },
    {
      event: 'UserPromptSubmit',
      hook: 'user-prompt-submit',
      command: npxCommand('hook', 'user-prompt-submit'),
    },
    // SessionEnd runs while the session is shutting down; async keeps it from
    // blocking Claude Code's exit path.
    {
      event: 'SessionEnd',
      hook: 'session-end',
      command: npxCommand('hook', 'session-end'),
      async: true,
    },
  ];
  const mergedHooks: Record<string, unknown> = { ...(settings.hooks ?? {}) };
  let hooksChanged = false;
  for (const spec of hookSpecs) {
    const merged = mergeHookEvent(
      mergedHooks[spec.event],
      spec.hook,
      spec.command,
      spec.async
    );
    mergedHooks[spec.event] = merged.groups;
    if (merged.changed) hooksChanged = true;
  }

  // 0.4.0 gate: advisory PreToolUse handlers, replacing any earlier deepindex
  // entry on the event.
  const preToolUse = mergePreToolUse(mergedHooks.PreToolUse);
  mergedHooks.PreToolUse = preToolUse.groups;
  if (preToolUse.changed) hooksChanged = true;

  // Retired in 0.4.0: the per-tool-call PostToolUse capture spawned an npx
  // process on every tool call and wrote a log nothing read. Remove the
  // deepindex-owned entries; a user's own PostToolUse handlers stay.
  const postToolUseBefore = normalizeGroups(mergedHooks.PostToolUse);
  const retired = stripDeepindexHooks(postToolUseBefore, 'post-tool-use');
  if (retired.length === 0) delete mergedHooks.PostToolUse;
  else mergedHooks.PostToolUse = retired;
  if (JSON.stringify(retired) !== JSON.stringify(postToolUseBefore)) {
    hooksChanged = true;
  }
  settings.hooks = mergedHooks;

  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + '\n');
  return { path: settingsPath, mcpAdded, hooksAdded: hooksChanged, restartRequired: hooksChanged };
}
