// Claude Code hook context arrives on stdin as a JSON object. SessionEnd's
// payload carries the real session id, which the installer's command cannot
// know in advance; ignoring it made every session write session-unknown.md.
// UserPromptSubmit delivers the prompt and PostToolUse the tool name the same
// way, so the installed commands never bake either into argv.

import { basename } from 'node:path';

export interface HookPayload {
  sessionId?: string;
  event?: string;
  summary?: string;
  prompt?: string;
  toolName?: string;
  /**
   * PreToolUse only: the tool's own input. The gate reads `pattern` (Grep,
   * Glob) and `command` (Bash); every other field is ignored rather than
   * copied, so a hook never carries more of the tool call than it needs.
   */
  toolInput?: { pattern?: string; command?: string };
}

/** Parse a hook stdin payload defensively. Anything that is not a JSON object
 *  yields an empty payload — a hook must never fail the harness's shutdown
 *  path over malformed input. */
export function parseHookPayload(raw: string): HookPayload {
  if (!raw || !raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const obj = parsed as Record<string, unknown>;
  const payload: HookPayload = {};
  if (typeof obj.session_id === 'string' && obj.session_id) payload.sessionId = obj.session_id;
  if (typeof obj.hook_event_name === 'string' && obj.hook_event_name) payload.event = obj.hook_event_name;
  if (typeof obj.summary === 'string') payload.summary = obj.summary;
  if (typeof obj.prompt === 'string') payload.prompt = obj.prompt;
  if (typeof obj.tool_name === 'string') payload.toolName = obj.tool_name;
  if (obj.tool_input !== null && typeof obj.tool_input === 'object' && !Array.isArray(obj.tool_input)) {
    const input = obj.tool_input as Record<string, unknown>;
    const toolInput: HookPayload['toolInput'] = {};
    if (typeof input.pattern === 'string') toolInput.pattern = input.pattern;
    if (typeof input.command === 'string') toolInput.command = input.command;
    if (toolInput.pattern !== undefined || toolInput.command !== undefined) {
      payload.toolInput = toolInput;
    }
  }
  return payload;
}

/** Read the hook payload from a stream (stdin by default). A terminal is not
 *  a hook: never block waiting for a human to type JSON. */
export async function readHookStdin(stream: NodeJS.ReadStream = process.stdin): Promise<string> {
  if (stream.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  return Buffer.concat(chunks).toString('utf8');
}

/** Read and parse the hook payload in one step (all hook verbs use this). */
export async function readHookPayload(
  stream: NodeJS.ReadStream = process.stdin
): Promise<HookPayload> {
  return parseHookPayload(await readHookStdin(stream));
}

/**
 * A session id is attacker-influenced input: it is interpolated into a log
 * file name. Keep it to a safe character set, drop any directory portion, and
 * never let `.`/`..` survive as the whole name.
 */
export function safeSessionId(id: string): string {
  const base = basename(id).replace(/[^A-Za-z0-9._-]/g, '_');
  return !base || base === '.' || base === '..' ? 'unknown' : base;
}
