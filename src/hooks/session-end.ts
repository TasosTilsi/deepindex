// Phase 6: SessionEnd hook — write session summary (HOOK-03). Deterministic.

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { refuseSymlinkedTarget } from '../scaffold.js';
import { safeSessionId } from './payload.js';

export interface HookResult {
  ok: boolean;
  message: string;
}

/** SessionEnd: write a session summary file. */
export function sessionEnd(
  sessionId: string,
  summary: string,
  logDir = '.deepindex'
): HookResult {
  try {
    // The session id is interpolated into a file name; sanitize it before use and
    // refuse a planted symlink at the directory or the final file.
    const safeId = safeSessionId(sessionId);
    const dir = resolve(logDir);
    const stopAt = dirname(dir);
    const path = join(dir, `session-${safeId}.md`);
    const refusal =
      refuseSymlinkedTarget(dir, stopAt) ?? refuseSymlinkedTarget(path, stopAt);
    if (refusal) return { ok: false, message: refusal };

    mkdirSync(dir, { recursive: true });
    writeFileSync(path, `# Session ${safeId}\n\n${summary}\n`);
    return { ok: true, message: `wrote session summary: ${path}` };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, message };
  }
}
