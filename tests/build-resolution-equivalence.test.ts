import { describe, it, expect } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type Database from 'better-sqlite3';
import { initDb } from '../src/graph/db.js';
import { buildGraph } from '../src/graph/build.js';
import { buildReferenceEdges, resolveReferences } from '../src/graph/reference-graph.js';

const BASE: Record<string, string> = {
  'src/lib.ts': `export function helper(): number { return 1; }
export class Service { run(): number { return 2; } }
`,
  'src/use.ts': `import { helper } from './lib';
export function use(): number { return helper() + later(); }
`,
  'src/consumer2.ts': `import { helper } from './lib';
export function consume(): number { return helper(); }
`,
  'src/receiver.ts': `import { Service } from './lib';
export function callService(s: Service): number { return s.run(); }
`,
  'src/other.ts': `export function other(): number { return 0; }
export function shared(): number { return 4; }
`,
  'src/sharedUse.ts': `import { shared } from './other';
export function useShared(): number { return shared(); }
`,
  'src/sharedUse2.ts': `import { shared } from './other';
export function useShared2(): number { return shared(); }
`,
};

function writeBase(root: string): void {
  mkdirSync(join(root, 'src'), { recursive: true });
  for (const [path, content] of Object.entries(BASE)) {
    writeFileSync(join(root, path), content);
  }
}

/** `(id, target_symbol_id, confidence)` exactly as stored. */
function literalSnapshot(db: Database.Database) {
  return {
    refs: db
      .prepare('SELECT id, target_symbol_id, confidence FROM symbol_refs ORDER BY id')
      .all(),
    edges: db
      .prepare(
        'SELECT from_symbol_id, to_symbol_id, kind FROM edges ORDER BY from_symbol_id, to_symbol_id, kind'
      )
      .all(),
  };
}

/** Resolutions keyed by source location and target identity, so symbol ids may differ. */
function structuralSnapshot(db: Database.Database) {
  const refs = db
    .prepare(
      `SELECT f.path AS file, r.start_line AS line, r.start_col AS col,
              r.name AS name, r.kind AS kind, r.confidence AS confidence,
              tf.path AS targetFile, t.name AS targetName, t.start_line AS targetLine
         FROM symbol_refs r
         JOIN files f ON f.id = r.file_id
         LEFT JOIN symbols t ON t.id = r.target_symbol_id
         LEFT JOIN files tf ON tf.id = t.file_id
        ORDER BY f.path, r.start_line, r.start_col, r.name, r.kind, r.id`
    )
    .all() as Array<{
    file: string;
    line: number;
    col: number;
    name: string;
    kind: string;
    confidence: string;
    targetFile: string | null;
    targetName: string | null;
    targetLine: number | null;
  }>;
  const edges = db
    .prepare(
      `SELECT ff.path AS fromFile, fs.name AS fromName, fs.start_line AS fromLine,
              tf.path AS toFile, ts.name AS toName, ts.start_line AS toLine, e.kind AS kind
         FROM edges e
         JOIN symbols fs ON fs.id = e.from_symbol_id
         JOIN files ff ON ff.id = fs.file_id
         JOIN symbols ts ON ts.id = e.to_symbol_id
         JOIN files tf ON tf.id = ts.file_id
        ORDER BY ff.path, fs.start_line, fs.name, tf.path, ts.start_line, ts.name, e.kind`
    )
    .all() as Array<{
    fromFile: string;
    fromName: string;
    fromLine: number;
    toFile: string;
    toName: string;
    toLine: number;
    kind: string;
  }>;
  return {
    refs: refs.map(
      (r) =>
        `${r.file}|${r.line}|${r.col}|${r.name}|${r.kind}|${r.confidence}|${r.targetFile ?? ''}|${r.targetName ?? ''}|${r.targetLine ?? ''}`
    ),
    edges: edges.map(
      (e) => `${e.fromFile}|${e.fromLine}|${e.fromName}|${e.toFile}|${e.toLine}|${e.toName}|${e.kind}`
    ),
  };
}

function refTarget(db: Database.Database, file: string, name: string) {
  return db
    .prepare(
      `SELECT r.confidence AS confidence, t.name AS target, tf.path AS targetPath
         FROM symbol_refs r
         JOIN files f ON f.id = r.file_id
         LEFT JOIN symbols t ON t.id = r.target_symbol_id
         LEFT JOIN files tf ON tf.id = t.file_id
        WHERE f.path = ? AND r.name = ?`
    )
    .get(file, name) as
    | { confidence: string; target: string | null; targetPath: string | null }
    | undefined;
}

async function runScenario(
  mutate: (root: string) => void,
  verify?: (db: Database.Database) => void
): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), 'deepindex-resolve-eq-'));
  const dbDir = mkdtempSync(join(tmpdir(), 'deepindex-resolve-eq-db-'));
  const dbA = initDb(join(dbDir, 'a.db'));
  const dbB = initDb(join(dbDir, 'b.db'));
  try {
    writeBase(root);
    await buildGraph(dbA, root);
    mutate(root);
    await buildGraph(dbA, root);
    verify?.(dbA);

    const narrowedLiteral = literalSnapshot(dbA);
    const narrowedStructural = structuralSnapshot(dbA);

    // The former build always ran this full pass. On the same rows and ids it must
    // reproduce the narrowed result byte for byte.
    resolveReferences(dbA);
    buildReferenceEdges(dbA);
    expect(literalSnapshot(dbA)).toEqual(narrowedLiteral);

    // A forced full build of the same tree must agree on every resolution decision.
    await buildGraph(dbB, root, { force: true });
    expect(structuralSnapshot(dbB)).toEqual(narrowedStructural);
  } finally {
    dbA.close();
    dbB.close();
    rmSync(root, { recursive: true, force: true });
    rmSync(dbDir, { recursive: true, force: true });
  }
}

describe('narrowed reference resolution equivalence', () => {
  it('matches a full pass after adding a symbol', async () => {
    await runScenario((root) => {
      const lib = join(root, 'src/lib.ts');
      writeFileSync(
        lib,
        BASE['src/lib.ts'] + 'export function later(): number { return 5; }\n'
      );
    });
  });

  it('matches a full pass after renaming a symbol', async () => {
    await runScenario((root) => {
      writeFileSync(
        join(root, 'src/lib.ts'),
        `export function assist(): number { return 1; }
export class Service { run(): number { return 2; } }
`
      );
      writeFileSync(
        join(root, 'src/use.ts'),
        `import { assist } from './lib';
export function use(): number { return assist() + later(); }
`
      );
      writeFileSync(
        join(root, 'src/consumer2.ts'),
        `import { assist } from './lib';
export function consume(): number { return assist(); }
`
      );
    });
  });

  it('matches a full pass after moving a symbol between files', async () => {
    await runScenario(
      (root) => {
        writeFileSync(
          join(root, 'src/lib.ts'),
          BASE['src/lib.ts'] + 'export function shared(): number { return 4; }\n'
        );
        writeFileSync(
          join(root, 'src/other.ts'),
          'export function other(): number { return 0; }\n'
        );
        writeFileSync(
          join(root, 'src/sharedUse.ts'),
          `import { shared } from './lib';
export function useShared(): number { return shared(); }
`
        );
        // sharedUse2.ts still imports `shared` from ./other: unchanged caller, changed target.
      },
      (db) => {
        // An unchanged file's ref was re-resolved: its import no longer provides the name.
        expect(refTarget(db, 'src/sharedUse2.ts', 'shared')).toMatchObject({
          confidence: 'unresolved',
          target: null,
        });
        expect(refTarget(db, 'src/sharedUse.ts', 'shared')).toMatchObject({
          confidence: 'exact',
          target: 'shared',
          targetPath: 'src/lib.ts',
        });
      }
    );
  });

  it('matches a full pass after deleting a file', async () => {
    await runScenario((root) => {
      unlinkSync(join(root, 'src/other.ts'));
    });
  });

  it('matches a full pass after an export and kind change', async () => {
    await runScenario(
      (root) => {
        writeFileSync(
          join(root, 'src/lib.ts'),
          `export class helper { value = 1; }
export class Service { run(): number { return 2; } }
`
        );
        writeFileSync(
          join(root, 'src/other.ts'),
          `export function other(): number { return 0; }
function shared(): number { return 4; }
`
        );
      },
      (db) => {
        // use.ts was not re-parsed, yet its exact call must stop binding to the class.
        expect(refTarget(db, 'src/use.ts', 'helper')).toMatchObject({
          confidence: 'unresolved',
          target: null,
        });
      }
    );
  });

  it('matches a full pass on a no-change rebuild', async () => {
    await runScenario(() => {});
  });
});
