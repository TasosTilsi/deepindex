// A small worker-thread pool for parsing. The main thread keeps every DB write and
// the per-file transaction discipline; workers only turn text into a ParseResult.
//
// The sibling worker file exists as `.js` in a build and `.ts` under tsx/vitest, so
// the pool picks whichever is on disk and adds the tsx loader only for the source
// form. A failed parse returns `failed: true` (handled by the caller); a worker
// crash rejects with the file that was in flight.

import { Worker } from 'node:worker_threads';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { ParseResult } from './parse.js';

interface WorkerReply {
  id: number;
  result?: ParseResult;
  error?: string;
}

interface Pending {
  absPath: string;
  resolve(result: ParseResult): void;
  reject(error: Error): void;
}

export class ParsePool {
  private readonly workers: Worker[] = [];
  private readonly idle: Worker[] = [];
  private readonly pending = new Map<number, Pending>();
  private readonly queue: Array<{ id: number; absPath: string; content: string; ext: string }> = [];
  private nextId = 1;
  private closed = false;

  constructor(jobs: number) {
    const jsUrl = new URL('./parse-worker.js', import.meta.url);
    const tsUrl = new URL('./parse-worker.ts', import.meta.url);
    const compiled = existsSync(fileURLToPath(jsUrl));
    const workerUrl = compiled ? jsUrl : tsUrl;
    const execArgv = compiled ? [] : ['--import', 'tsx'];
    for (let index = 0; index < jobs; index++) {
      const worker = new Worker(workerUrl, { execArgv });
      worker.on('message', (reply: WorkerReply) => this.onMessage(worker, reply));
      worker.on('error', (error) => this.failAll(error));
      this.workers.push(worker);
      this.idle.push(worker);
    }
  }

  parse(absPath: string, content: string, ext: string): Promise<ParseResult> {
    if (this.closed) return Promise.reject(new Error('parse pool is closed'));
    const id = this.nextId++;
    return new Promise<ParseResult>((resolve, reject) => {
      this.pending.set(id, { absPath, resolve, reject });
      this.queue.push({ id, absPath, content, ext });
      this.drain();
    });
  }

  private drain(): void {
    while (this.queue.length > 0 && this.idle.length > 0) {
      const task = this.queue.shift()!;
      const worker = this.idle.pop()!;
      worker.postMessage(task);
    }
  }

  private onMessage(worker: Worker, reply: WorkerReply): void {
    const pending = this.pending.get(reply.id);
    this.pending.delete(reply.id);
    this.idle.push(worker);
    if (pending === undefined) {
      this.drain();
      return;
    }
    if (reply.error !== undefined || reply.result === undefined) {
      pending.reject(
        new Error(`parse worker failed for ${pending.absPath}: ${reply.error ?? 'no result'}`)
      );
    } else {
      pending.resolve(reply.result);
    }
    this.drain();
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    this.queue.length = 0;
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all(this.workers.map((worker) => worker.terminate()));
  }
}
