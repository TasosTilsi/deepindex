// Phase 6: PostToolUse hook — capture tool calls (HOOK-03). Records tool usage
// to a session log. Deterministic, no LLM.

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { refuseSymlinkedTarget } from '../scaffold.js';
import { safeSessionId } from './payload.js';

export interface HookResult {
  ok: boolean;
  message: string;
}

/** PostToolUse: append a tool-call record to the session log. */
export function postToolUse(
  toolName: string,
  sessionId: string,
  logDir = '.deepindex'
): HookResult {
  try {
    // The repository is untrusted input: `.deepindex` or the log file inside it
    // may be a planted symlink pointing outside. Refuse before creating or
    // appending anything.
    const dir = resolve(logDir);
    const stopAt = dirname(dir);
    const logPath = join(dir, 'tool-use.log');
    const refusal =
      refuseSymlinkedTarget(dir, stopAt) ?? refuseSymlinkedTarget(logPath, stopAt);
    if (refusal) return { ok: false, message: refusal };

    mkdirSync(dir, { recursive: true });
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      sessionId: safeSessionId(sessionId),
      tool: toolName,
    });
    appendFileSync(logPath, line + '\n');
    return { ok: true, message: `captured tool use: ${toolName}` };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, message };
  }
}
