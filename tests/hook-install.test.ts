import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installClaudeSettings } from '../src/mcp/install.js';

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
    Array<{ hooks: Array<{ type?: string; command?: string; async?: boolean }>; matcher?: string }>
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
      for (const event of ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'SessionEnd']) {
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
      expect(Array.isArray(parsed.hooks.PostToolUse)).toBe(true);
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
      for (const event of ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'SessionEnd']) {
        const deepindexCommands = hooks[event]
          .flatMap((group) => group.hooks)
          .filter((hook) => /^npx -y deepindex@/.test(hook.command ?? ''));
        expect(deepindexCommands, `${event} must have exactly one deepindex entry`).toHaveLength(1);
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
});
