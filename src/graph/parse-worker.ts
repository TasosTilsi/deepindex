// Worker half of the parse pool. One file per message; the main thread owns the
// database, so nothing here touches SQLite. A tree-sitter WASM instance lives in
// this thread only, which is why memory scales with jobs rather than repo size.

import { parentPort } from 'node:worker_threads';
import { parseFile } from './parse.js';

interface ParseTask {
  id: number;
  absPath: string;
  content: string;
  ext: string;
}

if (parentPort === null) {
  // Imported rather than spawned: nothing to do.
} else {
  const port = parentPort;
  port.on('message', async (task: ParseTask) => {
    try {
      const result = await parseFile(task.absPath, task.content, task.ext);
      port.postMessage({ id: task.id, result });
    } catch (err) {
      port.postMessage({
        id: task.id,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  });
}
