import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installClaudeSettings } from '../src/mcp/install.js';
import { readVersion } from '../src/version.js';

const PIN = readVersion();
// Any version other than the one this checkout pins simulates an upgrade.
const OLD = '0.3.4';

/**
 * Claude Code hooks are an event -> array-of-groups structure:
 *
 *   "hooks": { "SessionStart": [{ "hooks": [{ "type": "command", "command": "..." }] }] }
 *
 * The installer used to write a bare command string and replace whatever the
 * user had for the four events it owns. Both made the generated settings
 * invalid or destructive depending on the version of Claude Code. These tests
 * lock the valid shape and the additive merge.
 */
function tempProj(): string {
  return mkdtempSync(join(tmpdir(), 'deepindex-hook-install-'));
}

function readSettings(proj: string): {
  hooks: Record<
    string,
    Array<{
      hooks: Array<{ type?: string; command?: string; async?: boolean; if?: string }>;
      matcher?: string;
    }>
  >;
} {
  return JSON.parse(readFileSync(join(proj, '.claude', 'settings.json'), 'utf8'));
}

describe('installClaudeSettings: hook shape', () => {
  it('writes each event as an array of hook groups with a command entry', () => {
    const proj = tempProj();
    try {
      installClaudeSettings(proj);
      const { hooks } = readSettings(proj);
      for (const event of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'SessionEnd']) {
        expect(Array.isArray(hooks[event]), `${event} must be an array`).toBe(true);
        expect(hooks[event][0].hooks[0].type).toBe('command');
      }
      expect(hooks.SessionStart[0].hooks[0].command).toMatch(/^npx -y deepindex@/);
      // SessionEnd must not block Claude Code's shutdown path.
      expect(hooks.SessionEnd[0].hooks[0]).toMatchObject({
        type: 'command',
        async: true,
      });
      expect(hooks.SessionStart[0].hooks[0].command).toMatch(/ hook session-start$/);
      expect(hooks.SessionEnd[0].hooks[0].command).toMatch(/ hook session-end$/);
      // 0.4.0: the per-tool-call PostToolUse hook is gone from every installer.
      expect(hooks.PostToolUse).toBeUndefined();
    } finally {
      rmSync(proj, { recursive: true, force: true });
    }
  });

  it('writes the advisory PreToolUse gate for Grep|Glob plus grep-like Bash', () => {
    const proj = tempProj();
    try {
      installClaudeSettings(proj);
      const { hooks } = readSettings(proj);
      const groups = hooks.PreToolUse;
      expect(groups).toHaveLength(2);
      expect(groups[0].matcher).toBe('Grep|Glob');
      expect(groups[1].matcher).toBe('Bash');
      expect(groups[0].hooks).toHaveLength(1);
      expect(groups[1].hooks).toHaveLength(4);
      expect(groups[1].hooks.map((hook) => hook.if)).toEqual([
        'Bash(grep *)',
        'Bash(rg *)',
        'Bash(find *)',
        'Bash(fd *)',
      ]);
      // Advisory only: every command is the pinned hook verb, and no hook sets
      // a permission decision through the settings file.
      for (const group of groups) {
        for (const hook of group.hooks) {
          expect(hook.type).toBe('command');
          expect(hook.command).toMatch(/^npx -y deepindex@.+ hook pre-tool-use$/);
        }
      }
    } finally {
      rmSync(proj, { recursive: true, force: true });
    }
  });

  it('preserves pre-existing handlers and appends the deepindex group', () => {
    const proj = tempProj();
    try {
      const userStart = { hooks: [{ type: 'command', command: 'echo user-start' }] };
      const userPrompt = { hooks: [{ type: 'command', command: 'echo user-prompt' }] };
      const settingsPath = join(proj, '.claude', 'settings.json');
      mkdirSync(join(proj, '.claude'), { recursive: true });
      writeFileSync(
        settingsPath,
        JSON.stringify(
          {
            permissions: { allow: ['Bash(ls)'] },
            hooks: { SessionStart: [userStart], UserPromptSubmit: [userPrompt] },
          },
          null,
          2
        )
      );

      installClaudeSettings(proj);
      const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
      // Non-hook settings survive too.
      expect(parsed.permissions).toEqual({ allow: ['Bash(ls)'] });
      // The user's handlers are still first; the deepindex group is appended.
      expect(parsed.hooks.SessionStart[0]).toEqual(userStart);
      expect(parsed.hooks.SessionStart).toHaveLength(2);
      expect(parsed.hooks.SessionStart[1].hooks[0].command).toMatch(/^npx -y deepindex@/);
      expect(parsed.hooks.UserPromptSubmit[0]).toEqual(userPrompt);
      expect(parsed.hooks.UserPromptSubmit).toHaveLength(2);
      // Events the user did not have are created in the valid shape.
      expect(parsed.hooks.PostToolUse).toBeUndefined();
      expect(Array.isArray(parsed.hooks.PreToolUse)).toBe(true);
      expect(Array.isArray(parsed.hooks.SessionEnd)).toBe(true);
    } finally {
      rmSync(proj, { recursive: true, force: true });
    }
  });

  it('is idempotent: a second install does not duplicate the deepindex handler', () => {
    const proj = tempProj();
    try {
      installClaudeSettings(proj);
      installClaudeSettings(proj);
      const { hooks } = readSettings(proj);
      for (const event of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'SessionEnd']) {
        const deepindexCommands = hooks[event]
          .flatMap((group) => group.hooks)
          .filter((hook) => /^npx -y deepindex@/.test(hook.command ?? ''));
        // PreToolUse is the one event that installs more than one handler: one
        // for Grep|Glob and four `if`-narrowed Bash entries.
        expect(deepindexCommands, `${event} must have one deepindex handler set`).toHaveLength(
          event === 'PreToolUse' ? 5 : 1
        );
      }
    } finally {
      rmSync(proj, { recursive: true, force: true });
    }
  });

  it('reports restartRequired when hooks were added or changed', () => {
    const proj = tempProj();
    try {
      expect(installClaudeSettings(proj).restartRequired).toBe(true);
      // A second run changes nothing, so no restart is needed.
      expect(installClaudeSettings(proj).restartRequired).toBe(false);
    } finally {
      rmSync(proj, { recursive: true, force: true });
    }
  });

  it('upgrades old-version and legacy string hooks to exactly one fresh group per event', () => {
    const proj = tempProj();
    try {
      const userStart = { hooks: [{ type: 'command', command: 'echo user-start' }] };
      const userPre = { hooks: [{ type: 'command', command: 'echo pre-tool' }] };
      const settingsPath = join(proj, '.claude', 'settings.json');
      mkdirSync(join(proj, '.claude'), { recursive: true });
      // The old installer wrote bare command strings and replaced user hooks.
      // A user handler can still sit beside a legacy entry in a merged file.
      writeFileSync(
        settingsPath,
        JSON.stringify(
          {
            permissionMode: 'acceptEdits',
            hooks: {
              SessionStart: [userStart, `npx -y deepindex@${OLD} hook session-start`],
              UserPromptSubmit: `npx -y deepindex@${OLD} hook user-prompt-submit`,
              PostToolUse: `npx -y deepindex@${OLD} hook post-tool-use`,
              SessionEnd: `npx -y deepindex@${OLD} hook session-end`,
              PreToolUse: [userPre, `npx -y deepindex@${OLD} hook pre-tool-use`],
            },
          },
          null,
          2
        )
      );

      const r = installClaudeSettings(proj);
      expect(r.restartRequired).toBe(true);

      const parsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
      expect(parsed.permissionMode).toBe('acceptEdits');
      // The user's PreToolUse handler survives; the legacy deepindex one is
      // replaced by the fresh advisory groups.
      expect(parsed.hooks.PreToolUse[0]).toEqual(userPre);

      const deepindexHooks = (event: string) =>
        (parsed.hooks[event] as Array<{ hooks: Array<{ command?: string }> }>)
          .flatMap((group) => group.hooks)
          .filter((hook) => /^npx -y deepindex@/.test(hook.command ?? ''));

      for (const event of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'SessionEnd']) {
        const owned = deepindexHooks(event);
        expect(owned, `${event} must have the current deepindex hook set`).toHaveLength(
          event === 'PreToolUse' ? 5 : 1
        );
        for (const hook of owned) {
          expect(hook.command).toBe(
            `npx -y deepindex@${PIN} hook ${event
              .replace(/([a-z])([A-Z])/g, '$1-$2')
              .toLowerCase()}`
          );
        }
      }
      // The user's handler survives, ahead of the fresh deepindex groups.
      expect(parsed.hooks.SessionStart[0]).toEqual(userStart);
      expect(parsed.hooks.SessionStart).toHaveLength(2);
      expect(parsed.hooks.PreToolUse[0]).toEqual(userPre);
      expect(parsed.hooks.PreToolUse).toHaveLength(3);
      // The upgraded SessionEnd entry is async, so it cannot block shutdown.
      expect(parsed.hooks.SessionEnd[0].hooks[0].async).toBe(true);
      // The retired PostToolUse hook is removed, not merely left alone: it is
      // deepindex-owned and no longer part of the install.
      expect(parsed.hooks.PostToolUse).toBeUndefined();
      // No legacy bare string and no old-version command remains.
      for (const event of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'SessionEnd']) {
        expect(parsed.hooks[event].every((group: unknown) => typeof group === 'object')).toBe(true);
      }
      expect(JSON.stringify(parsed)).not.toContain(`deepindex@${OLD}`);

      // A same-version rerun stays idempotent (one group per event, no change).
      const again = installClaudeSettings(proj);
      expect(again.restartRequired).toBe(false);
      const reparsed = JSON.parse(readFileSync(settingsPath, 'utf8'));
      expect(reparsed.hooks.SessionStart).toHaveLength(2);
      expect(reparsed.hooks.UserPromptSubmit).toHaveLength(1);
      expect(reparsed.hooks.PreToolUse).toHaveLength(3);
      expect(reparsed.hooks.SessionEnd).toHaveLength(1);
      for (const event of ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'SessionEnd']) {
        if (event !== 'SessionStart' && event !== 'PreToolUse') {
          expect(reparsed.hooks[event]).toHaveLength(1);
        }
      }
    } finally {
      rmSync(proj, { recursive: true, force: true });
    }
  });
});
