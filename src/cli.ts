#!/usr/bin/env node
import { Command, Option } from 'commander';
import { buildGraph, RootMismatchError } from './graph/build.js';
import { BuildLockedError } from './graph/lock.js';
import { initDb, StoreVersionError } from './graph/db.js';
import { cacheStats, cacheDelete } from './cache.js';
import {
  DEFAULT_ISSUE_LIMIT,
  getHealth,
  loadConfig,
} from './health.js';
import { DEFAULT_TOP_K } from './retrieve.js';
import { runRetrieve } from './commands/retrieve.js';
import { runSearch } from './commands/search.js';
import { runFind } from './commands/find.js';
import { runUsages } from './commands/usages.js';
import { runCall } from './commands/callgraph.js';
import { runImpact } from './commands/impact.js';
import { runExplain } from './commands/explain.js';
import { runHistory } from './commands/history.js';
import { runAnalyze } from './commands/analyze.js';
import type { CommandResult } from './commands/result.js';
import { repair } from './repair.js';
import { createWatcher } from './watcher.js';
import { serve } from './serve.js';
import { adaptClaudeCode } from './adapter-claude-code.js';
import { projectFullGraph, validateProjection } from './graph/projection.js';
import { getImpact, findParallelStorage } from './graph/sql-impact.js';
import { syncRequirements, upsertRequirements } from './requirements/sync.js';
import {
  ImportUsageError,
  loadRequirementsExport,
  renderImport,
} from './requirements/import-verb.js';
import {
  applySignals,
  computeSignals,
  SignalUsageError,
  type SignalInput,
} from './signal.js';
import {
  appendGuidance,
  askGuidance,
  backupFiles,
  existingTargets,
  guardClaudeSettings,
  guidanceTarget,
  scaffoldRepo,
} from './scaffold.js';
import {
  normalizeRequirements,
  type NormalizeReport,
  type RequirementFormat,
} from './requirements/sources.js';
import { calculateReqCoverage } from './requirements/coverage.js';
import { gitIndex, gitSync, type IndexResult } from './git/indexer.js';
import { git } from './git/walker.js';
import { serveMcp } from './mcp/server.js';
import { installClaudeSettings } from './mcp/install.js';
import {
  bootstrapSemantic,
  embedAfterInstall,
  installInteractive,
  installHarness,
  type Harness,
} from './install.js';
import { registerProject } from './registry.js';
import { sessionStart } from './hooks/session-start.js';
import { userPromptSubmit } from './hooks/user-prompt-submit.js';
import { postToolUse } from './hooks/post-tool-use.js';
import { preToolUse } from './hooks/pre-tool-use.js';
import { sessionEnd } from './hooks/session-end.js';
import { readHookPayload } from './hooks/payload.js';
import { embed, autoEmbedStep } from './semantic/embed.js';
import { SemanticUnavailableError } from './semantic/embedder.js';
import { semanticSetEnabled, semanticSetup, semanticStatus } from './semantic/setup.js';
import { readVersion } from './version.js';
import { basename, join, relative, resolve } from 'node:path';
import { cpus } from 'node:os';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import type Database from 'better-sqlite3';

const program = new Command();

/** Shared preamble for read-only DB verbs: resolve --db, require an existing
 *  index, open the DB, run the action, format+exit on error. Centralizes the
 *  resolve/existsSync/initDb/try-catch boilerplate so each verb is its logic. */
function withDb<T>(
  verb: string,
  opts: { db: string },
  fn: (db: Database.Database) => T
): void {
  const dbPath = resolve(opts.db);
  if (!existsSync(dbPath)) {
    console.error(`deepindex ${verb}: no index — run \`deepindex index <repo>\` first`);
    process.exit(2);
  }
  const db = initDb(dbPath);
  try {
    fn(db);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`deepindex ${verb}: ${message}`);
    process.exit(1);
  } finally {
    db.close();
  }
}

/** Print a command module result: stdout text, stderr error, then the exit code. */
function emitCommandResult(result: CommandResult): void {
  if (result.output !== '') console.log(result.output);
  if (result.error !== undefined) console.error(result.error);
  process.exitCode = result.exitCode;
}

program
  .name('deepindex')
  .description('DeepIndex — self-healing context engineering framework')
  .version(readVersion());

program
  .command('index')
  .description('Index a repository: parse files, build graph, populate SQLite')
  .argument('<repo>', 'path to repository root')
  .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
  .option('--rebuild', 'force re-parse; also resets a store built for another root', false)
  .option('--embed', 'force semantic embedding this run (needs a cached model)')
  .option('--no-embed', 'skip semantic embedding for this run')
  .option('--jobs <n>', 'parse worker threads for a full build (default: auto)')
  .action(async (repo: string, opts: { db: string; rebuild: boolean; embed?: boolean; jobs?: string }) => {
    const repoPath = resolve(repo);
    if (!existsSync(repoPath)) {
      console.error(`deepindex index: repository not found: ${repoPath}`);
      process.exit(2);
    }
    const dbPath = resolve(opts.db);
    // Long verb — signal life on stdout before the (potentially minutes-long)
    // parse so an npx one-shot doesn't look dead. stdout (not stderr) per
    // user decision: guaranteed visible even in stderr-swallowing contexts.
    console.log(`indexing ${repoPath} ...`);
    const db = initDb(dbPath);
    try {
      let jobs = Math.min(4, Math.max(1, cpus().length - 1));
      if (opts.jobs !== undefined) {
        jobs = Number.parseInt(opts.jobs, 10);
        if (!Number.isInteger(jobs) || jobs < 1 || jobs > 8) {
          console.error(`deepindex index: --jobs must be an integer from 1 to 8 (got ${opts.jobs})`);
          process.exit(2);
        }
      }
      const stats = await buildGraph(db, repoPath, {
        force: opts.rebuild,
        resetOnRootChange: opts.rebuild,
        jobs,
      });
      // Also index git history into the knowledge graph (entities, backlinks).
      // Non-fatal: symbol indexing succeeds even if the repo isn't a git repo.
      // DI-07: degrade LOUDLY — a silently missing knowledge graph reads as a
      // broken install to scripted consumers.
      let gitStats: IndexResult | null = null;
      // Ask git whether the target is inside a work tree. Looking for `<repo>/.git` was
      // wrong twice over: a subdirectory of a repository has no `.git` of its own, so the
      // warning fired on monorepo packages and on the fixture inside this repository,
      // and it claimed the git layer was "skipped" while `gitIndex` ran and wrote rows
      // (PR #26 review, finding F3).
      if (git(repoPath, ['rev-parse', '--is-inside-work-tree']) !== 'true') {
        console.error(
          `deepindex index: not a git repository — knowledge-graph layer skipped (git-sync, search, and MCP entity tools will be empty for ${repoPath})`
        );
      }
      console.log('indexing git history ...');
      try {
        gitStats = gitIndex(db, repoPath);
      } catch {
        gitStats = null;
      }
      // Auto-embed after index (D-26b): gated on semantic.enabled AND a
      // cached model; never fatal, never downloads (no network here).
      // --no-embed / --embed make the choice explicit instead of incidental.
      const embedMode = opts.embed === false ? 'off' : opts.embed === true ? 'force' : 'auto';
      if (embedMode === 'off') {
        console.log('deepindex index: embedding skipped (--no-embed)');
      }
      try {
        await autoEmbedStep(db, repoPath, { mode: embedMode });
      } catch (err) {
        // embedding failure never fails indexing (RSK-4) — but never silent:
        // the detail goes to stderr so embed bugs stay debuggable (REVIEW
        // INFO 8).
        console.error(`deepindex index: auto-embed skipped (${err instanceof Error ? err.message : String(err)})`);
      }
      // Register the project so the multi-project dashboard can show it.
      // Non-fatal: indexing succeeds even if the registry can't be written.
      try {
        registerProject({ name: basename(repoPath), path: repoPath, dbPath });
      } catch {
        // registry write failed — ignore
      }
      if (stats.skippedOversizeFiles.length > 0) {
        console.error(
          `deepindex: skipped ${stats.skippedOversizeFiles.length} file(s) over [index] max_file_bytes ` +
            `(kept as file rows, not parsed): ${stats.skippedOversizeFiles.slice(0, 5).join(', ')}` +
            (stats.skippedOversizeFiles.length > 5 ? ', …' : '')
        );
      }
      const gitPart = gitStats
        ? `, ${gitStats.entitiesInserted} entities, ${gitStats.relationshipsWritten} backlinks`
        : '';
      console.log(
        `indexed ${stats.fileCount} files, ${stats.symbolCount} symbols, ${stats.brokenImportCount} broken imports${gitPart}`
      );
    } catch (err) {
      if (err instanceof RootMismatchError) {
        console.error(err.message);
        process.exit(2);
      }
      if (err instanceof BuildLockedError) {
        console.error(err.message);
        process.exit(2);
      }
      const message = err instanceof Error ? err.message : String(err);
      console.error(`deepindex index: ${message}`);
      process.exit(1);
    }
  });

program
  .command('health')
  .description('Print JSON health report for a repository index')
  .argument('<repo>', 'path to repository root')
  .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
  .option('--issues-limit <n>', 'maximum issues to return', String(DEFAULT_ISSUE_LIMIT))
  .option('--issues-offset <n>', 'issues to skip, for paging', '0')
  .action((repo: string, opts: { db: string; issuesLimit: string; issuesOffset: string }) => {
    const repoPath = resolve(repo);
    const dbPath = resolve(opts.db);
    if (!existsSync(dbPath)) {
      console.error('no index — run `deepindex index <repo>` first');
      process.exit(2);
    }
    if (!existsSync(repoPath)) {
      console.error(`deepindex health: repository not found: ${repoPath}`);
      process.exit(2);
    }
    const issueLimit = Number.parseInt(opts.issuesLimit, 10);
    if (!Number.isFinite(issueLimit) || issueLimit < 0) {
      console.error(`deepindex health: invalid --issues-limit: ${opts.issuesLimit}`);
      process.exit(2);
    }
    const issueOffset = Number.parseInt(opts.issuesOffset, 10);
    if (!Number.isFinite(issueOffset) || issueOffset < 0) {
      console.error(`deepindex health: invalid --issues-offset: ${opts.issuesOffset}`);
      process.exit(2);
    }
    const config = loadConfig(repoPath);
    const db = initDb(dbPath);
    try {
      const report = getHealth(db, { config, issueLimit, issueOffset });
      console.log(JSON.stringify(report, null, 2));
      process.exit(report.score >= config.repairBelow ? 0 : 1);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`deepindex health: ${message}`);
      process.exit(2);
    }
  });

program
  .command('signal')
  .description('Record test/lint signals into the health store')
  .argument('[signals...]', 'key=value pairs, e.g. tests_pass=148 tests_total=150')
  .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
  .option('--from-vitest <path>', 'parse a vitest JSON report (--reporter=json)')
  .option('--from-eslint <path>', 'parse an ESLint JSON report (-f json)')
  .option('--from-junit <path>', 'parse a JUnit XML file, or a directory of them')
  .option('--reset', 'delete every stored signal', false)
  .action(
    (
      signalArgs: string[],
      opts: {
        db: string;
        fromVitest?: string;
        fromEslint?: string;
        fromJunit?: string;
        reset: boolean;
      }
    ) => {
      // Issue #21: the work lives in src/signal.ts, which the tests can call in-process. The
      // action keeps only the process plumbing — a usage error exits 2, anything else 1 — so the
      // behaviour the spawn tests assert is unchanged.
      let input: SignalInput;
      try {
        input = computeSignals(signalArgs, opts, opts.reset);
      } catch (err) {
        if (err instanceof SignalUsageError) {
          console.error(`deepindex signal: ${err.message}`);
          process.exit(2);
        }
        const message = err instanceof Error ? err.message : String(err);
        console.error(`deepindex signal: ${message}`);
        process.exit(1);
      }

      withDb('signal', opts, (db) => {
        console.log(applySignals(db, { ...input, reset: opts.reset }));
      });
    }
  );

program
  .command('repair')
  .description('Run the 4-stage repair pipeline (deterministic → LLM)')
  .argument('<repo>', 'path to repository root')
  .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
  .option('--json', 'emit JSON to stdout', false)
  .action(async (repo: string, opts: { db: string; json: boolean }) => {
    const repoPath = resolve(repo);
    const dbPath = resolve(opts.db);
    if (!existsSync(dbPath)) {
      console.error(`deepindex repair: no index — run \`deepindex index <repo>\` first`);
      process.exit(2);
    }
    if (!existsSync(repoPath)) {
      console.error(`deepindex repair: repository not found: ${repoPath}`);
      process.exit(2);
    }
    const config = loadConfig(repoPath);
    const db = initDb(dbPath);
    const before = getHealth(db, { config });
    try {
      const result = await repair(db, repoPath);
      const after = getHealth(db, { config });
      if (opts.json) {
        console.log(
          JSON.stringify({ before, after, stages: result.stages, llmCost: result.llmCost }, null, 2)
        );
      } else {
        console.log(`before: ${before.score}`);
        for (const [i, s] of result.stages.entries()) {
          console.log(`stage ${i + 1}: ${s.ok ? 'ok' : 'fail'} — ${s.actions.join('; ')}`);
        }
        console.log(`after: ${after.score}`);
      }
      process.exit(after.score >= config.repairBelow ? 0 : 1);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`deepindex repair: ${message}`);
      process.exit(2);
    }
  });

program
  .command('retrieve')
  .description('Retrieve top-K files for a query')
  .argument('<query>', 'search query')
  .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
  .option('--top-k <n>', 'number of results', String(DEFAULT_TOP_K))
  .option('--json', 'emit JSON to stdout', false)
  .action((query: string, opts: { db: string; topK: string; json: boolean }) => {
    const dbPath = resolve(opts.db);
    if (!existsSync(dbPath)) {
      console.error(`deepindex retrieve: no index — run \`deepindex index <repo>\` first`);
      process.exit(2);
    }
    const db = initDb(dbPath);
    try {
      const result = runRetrieve(db, {
        query,
        topK: opts.topK,
        json: opts.json,
      });
      if (result.output !== '') console.log(result.output);
      if (result.error !== undefined) console.error(result.error);
      process.exitCode = result.exitCode;
    } finally {
      db.close();
    }
  });

  const requirements = program
    .command('requirements')
    .description('Import requirements from an external tracker export');

  requirements
    .command('import')
    .description('Import requirements from a Jira/GitHub export or a deepindex JSON file')
    .argument('<file>', 'path to the export file')
    .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
    .option('--format <format>', 'jira | github | deepindex', 'deepindex')
    .option('--dry-run', 'normalise and report without writing', false)
    .option('--json', 'emit a JSON summary', false)
    .action(
      async (
        file: string,
        opts: { db: string; format: string; dryRun: boolean; json: boolean }
      ) => {
        // Issue #21: the logic lives in src/requirements/import-verb.ts, which the tests call
        // in-process. The action keeps the process plumbing: usage errors exit 2, a file that
        // cannot be parsed or normalised exits 1, exactly as before.
        let report: NormalizeReport;
        try {
          report = loadRequirementsExport(file, opts.format);
        } catch (err) {
          if (err instanceof ImportUsageError) {
            console.error(`deepindex requirements import: ${err.message}`);
            process.exit(2);
          }
          const message = err instanceof Error ? err.message : String(err);
          console.error(`deepindex requirements import: ${message}`);
          process.exit(1);
        }

        for (const warning of report.warnings) {
          console.error(`deepindex requirements import: ${file}: ${warning}`);
        }

        if (opts.dryRun) {
          console.log(renderImport(report, { json: opts.json, dryRun: true }));
          return;
        }

        withDb('requirements import', opts, (db) => {
          const { imported, atomic } = upsertRequirements(db, report.requirements);
          console.log(
            renderImport(report, {
              json: opts.json,
              dryRun: false,
              format: opts.format,
              imported,
              atomic,
            })
          );
        });
      }
    );

  program
    .command('sync-requirements', { hidden: true })
    .description('Index requirements from a JSON file')
    .argument('<file>', 'path to requirements JSON file')
    .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
    .action(async (file: string, opts: { db: string }) => {
      const dbPath = resolve(opts.db);
      if (!existsSync(dbPath)) {
        console.error('deepindex sync-requirements: no index — run `deepindex index <repo>` first');
        process.exit(2);
      }
      const db = initDb(dbPath);
      try {
        const { imported, atomic } = syncRequirements(db, file);
        console.log(`Indexed ${imported} requirements and ${atomic} atomic statements.`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`deepindex sync-requirements: ${message}`);
        process.exit(1);
      }
    });

  program
    .command('check-req-coverage', { hidden: true })
    .description('Generate requirements traceability and coverage report')
    .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
    .action((opts: { db: string }) => {
      const dbPath = resolve(opts.db);
      if (!existsSync(dbPath)) {
        console.error('deepindex check-req-coverage: no index — run `deepindex index <repo>` first');
        process.exit(2);
      }
      const db = initDb(dbPath);
      try {
        const report = calculateReqCoverage(db);
        console.log('Requirements Coverage Report');
        console.log('==================================================');

        console.log('');
        console.log(`Orphan Requirements (no linked code): ${report.orphanRequirements.length}`);
        for (const req of report.orphanRequirements) {
          console.log(`- [${req.id}] ${req.title}`);
        }

        console.log('');
        console.log(`Untracked Code (no linked requirement): ${report.untrackedCode.length}`);
        for (const code of report.untrackedCode) {
          console.log(`- ${code.filePath} [${code.symbol}]`);
        }

        console.log('==================================================');
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`deepindex check-req-coverage: ${message}`);
        process.exit(1);
      }
    });

  program
    .command('analyze-impact', { hidden: true })
    .description('Find impact chain for a specific table (Table -> Query -> File -> Service)')
    .argument('<table_name>', 'name of the database table')
    .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
    .option('--domain <domain>', 'filter by domain')
    .option('--region <region>', 'filter by region')
    .option('--system <system>', 'filter by system')
    .action((tableName: string, opts: { db: string; domain?: string; region?: string; system?: string }) => {
      const dbPath = resolve(opts.db);
      if (!existsSync(dbPath)) {
        console.error('deepindex analyze-impact: no index — run `deepindex index <repo>` first');
        process.exit(2);
      }
      const db = initDb(dbPath);
      try {
        const graph = projectFullGraph(db);
        const impact = getImpact(graph, tableName, {
          domain: opts.domain,
          region: opts.region,
          system: opts.system,
        });

        if (impact.affectedQueries.length === 0) {
          console.log(`no queries found touching table: ${tableName} (or filtered out by context tags)`);
          process.exit(0);
        }

        console.log(`Impact report for table: ${tableName}`);
        console.log('--------------------------------------------------');

        for (const q of impact.affectedQueries) {
          const service = graph.files.get(q.file) || 'unknown service';
          console.log(`Query ${q.id} in ${q.file} -> ${service}`);
        }

        console.log('--------------------------------------------------');
        console.log(`Summary: ${impact.affectedFiles.length} files, ${impact.affectedServices.length} services affected.`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`deepindex analyze-impact: ${message}`);
        process.exit(1);
      }
    });

  program
    .command('check-parallel-storage', { hidden: true })
    .description('Identify tables found in multiple storage systems')
    .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
    .option('--domain <domain>', 'filter by domain')
    .option('--region <region>', 'filter by region')
    .option('--system <system>', 'filter by system')
    .action((opts: { db: string; domain?: string; region?: string; system?: string }) => {
      const dbPath = resolve(opts.db);
      if (!existsSync(dbPath)) {
        console.error('deepindex check-parallel-storage: no index — run `deepindex index <repo>` first');
        process.exit(2);
      }
      const db = initDb(dbPath);
      try {
        const graph = projectFullGraph(db);
        const parallel = findParallelStorage(graph, {
          domain: opts.domain,
          region: opts.region,
          system: opts.system,
        });

        if (parallel.length === 0) {
          console.log('no parallel storage detected');
          process.exit(0);
        }

        console.log('Parallel Storage Report:');
        console.log('--------------------------------------------------');
        for (const item of parallel) {
          console.log(`Table [${item.tableName}] found in: ${item.systems.join(', ')}`);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`deepindex check-parallel-storage: ${message}`);
        process.exit(1);
      }
    });
  program
    .command('serve')
    .description('Start the POST /context HTTP server')
    .option('-p, --port <n>', 'port number', '7331')
    .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
    .option('--host <addr>', 'loopback bind address (default 127.0.0.1)', '127.0.0.1')
    .action(async (opts: { port: string; db: string; host: string }) => {
      const port = Number.parseInt(opts.port, 10);
      if (!Number.isFinite(port) || port <= 0) {
        console.error(`deepindex serve: invalid --port: ${opts.port}`);
        process.exit(2);
      }
      const dbPath = resolve(opts.db);
      let handle: Awaited<ReturnType<typeof serve>> | null = null;
      try {
        handle = await serve({ port, dbPath, host: opts.host });
        console.log(`deepindex serve: listening on ${opts.host}:${handle.port}`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`deepindex serve: ${message}`);
        process.exit(2);
      }
      const shutdown = async () => {
        if (handle) {
          await handle.close();
          handle = null;
        }
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    });

  program
    .command('list-tables', { hidden: true })
    .description('List all discovered database tables')
    .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
    .action((opts: { db: string }) => {
      withDb('list-tables', opts, (db) => {
        const tables = db.prepare('SELECT DISTINCT table_name FROM query_tables ORDER BY table_name').all() as { table_name: string }[];
        if (tables.length === 0) {
          console.log('no tables discovered');
        } else {
          console.log('Discovered Tables:');
          for (const t of tables) {
            console.log(`- ${t.table_name}`);
          }
        }
      });
    });

  program
    .command('find-table-usage', { hidden: true })
    .description('Find code reading/writing a specific table')
    .argument('<table_name>', 'name of the database table')
    .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
    .action((tableName: string, opts: { db: string }) => {
      withDb('find-table-usage', opts, (db) => {
        const graph = projectFullGraph(db);
        const impact = getImpact(graph, tableName);
        if (impact.affectedQueries.length === 0) {
          console.log(`table ${tableName} not found in index`);
          return;
        }
        console.log(`Usage of table ${tableName}:`);
        for (const q of impact.affectedQueries) {
          const service = graph.files.get(q.file);
          const svc = service ? ` (${service})` : '';
          console.log(`- ${q.file}${svc}`);
        }
      });
    });

  program
    .command('summarize-graph', { hidden: true })
    .description('Print a summary of the indexed SQL-impact projection')
    .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
    .action((opts: { db: string }) => {
      withDb('summarize-graph', opts, (db) => {
        const graph = projectFullGraph(db);
        console.log(`Projection built: ${graph.tables.size} tables, ${graph.queries.size} queries, ${graph.files.size} services.`);
      });
    });

  program
    .command('build-graph', { hidden: true })
    .description('Build and validate the data-flow projection from indexed SQL/data-flow tables')
    .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
    .option('--json', 'emit JSON to stdout', false)
    .action((opts: { db: string; json: boolean }) => {
      withDb('build-graph', opts, (db) => {
        const graph = projectFullGraph(db);
        const v = validateProjection(db, graph);
        if (opts.json) {
          console.log(JSON.stringify(v, null, 2));
        } else {
          console.log(`Data-flow graph: ${v.tableCount} tables, ${v.queryCount} queries, ${v.serviceCount} services.`);
          const issues = v.queriesWithoutTables.length + v.filesWithSqlNoService.length;
          if (issues === 0) {
            console.log('Validation: OK');
          } else {
            console.log(`Validation: ${issues} issue(s)`);
            for (const qid of v.queriesWithoutTables) {
              console.log(`- query ${qid} has no table references`);
            }
            for (const f of v.filesWithSqlNoService) {
              console.log(`- file ${f} has SQL but no service mapping`);
            }
          }
        }
      });
    });

  program
    .command('watch')
    .description('Watch files for changes and invalidate summary cache')
    .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
    .option('--no-ignore', 'disable .gitignore and other default ignores')
    .option('--debounce <ms>', 'debounce window in ms', '250')
    .action((opts: { db: string; ignore: boolean; debounce: string }) => {
      const dbPath = resolve(opts.db);
      const debounce = Number.parseInt(opts.debounce, 10);
      if (!Number.isFinite(debounce) || debounce < 0) {
        console.error(`deepindex watch: invalid --debounce: ${opts.debounce}`);
        process.exit(2);
      }
      const ignored = opts.ignore === false ? null : undefined;
      let handle: ReturnType<typeof createWatcher> | null = null;
      try {
        handle = createWatcher({
          dbPath,
          roots: [process.cwd()],
          debounceMs: debounce,
          ignored,
          onReady: () => console.log('watching'),
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`deepindex watch: ${message}`);
        process.exit(1);
      }
      const shutdown = async () => {
        if (handle) {
          await handle.close();
          handle = null;
        }
        process.exit(0);
      };
      process.on('SIGINT', shutdown);
      process.on('SIGTERM', shutdown);
    });

  program
    .command('git-index', { hidden: true })
    .description('Index full git history into the knowledge graph (entities, backlinks, FTS5)')
    .argument('<repo>', 'path to git repository root')
    .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
    .action((repo: string, opts: { db: string }) => {
      const repoPath = resolve(repo);
      if (!existsSync(repoPath)) {
        console.error(`deepindex git-index: repository not found: ${repoPath}`);
        process.exit(2);
      }
      const db = initDb(resolve(opts.db));
      try {
        const r = gitIndex(db, repoPath);
        console.log(
          `indexed ${r.commitsProcessed} commits, ${r.entitiesInserted} entities inserted, ` +
            `${r.entitiesUpdated} updated, ${r.relationshipsWritten} backlinks`
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`deepindex git-index: ${message}`);
        process.exit(1);
      } finally {
        db.close();
      }
    });

  program
    .command('git-sync', { hidden: true })
    .description('Incrementally index commits since last_indexed_sha')
    .argument('<repo>', 'path to git repository root')
    .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
    .option('--full', 'force full reindex', false)
    .action(async (repo: string, opts: { db: string; full: boolean }) => {
      const repoPath = resolve(repo);
      if (!existsSync(repoPath)) {
        console.error(`deepindex git-sync: repository not found: ${repoPath}`);
        process.exit(2);
      }
      const db = initDb(resolve(opts.db));
      try {
        const r = opts.full ? gitIndex(db, repoPath) : gitSync(db, repoPath);
        if (r.commitsProcessed === 0) {
          console.log('0 commits to process');
        } else {
          console.log(
            `synced ${r.commitsProcessed} commits, ${r.entitiesInserted} entities inserted, ` +
              `${r.entitiesUpdated} updated, ${r.relationshipsWritten} backlinks`
          );
        }
        // Auto-embed after git-sync (D-26b) — same non-fatal gate as index.
        try {
          await autoEmbedStep(db, repoPath);
        } catch (err) {
          // embedding failure never fails git-sync (RSK-4) — never silent.
          console.error(`deepindex git-sync: auto-embed skipped (${err instanceof Error ? err.message : String(err)})`);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`deepindex git-sync: ${message}`);
        process.exit(1);
      } finally {
        db.close();
      }
    });

  program
    .command('embed')
    .description('Embed the semantic corpus into vec tables (hash-guarded, incremental)')
    .argument('[repo]', 'path to repository root', '.')
    .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
    .option('--full', 'force re-embedding of every doc, ignoring the hash guard', false)
    .addOption(new Option('--fetch-model', 'removed in 0.4.0: use deepindex semantic setup').hideHelp())
    .action(async (repo: string, opts: { db: string; fetchModel?: boolean; full: boolean }) => {
      if (opts.fetchModel) {
        console.error(
          'deepindex embed: --fetch-model was removed in 0.4.0 — run `deepindex semantic setup` to fetch the model'
        );
        process.exit(2);
      }
      const repoPath = resolve(repo);
      if (!existsSync(repoPath)) {
        console.error(`deepindex embed: repository not found: ${repoPath}`);
        process.exit(2);
      }
      const dbPath = resolve(opts.db);
      if (!existsSync(dbPath)) {
        console.error(`deepindex embed: no index — run \`deepindex index <repo>\` first`);
        process.exit(2);
      }
      const db = initDb(dbPath);
      try {
        // NO explicit model: embed()'s config-aware default re-derives the
        // same name from the same [semantic] config.
        // Explicit verb: the user asked for this embed, so the repository's configured
        // model directory is authorized for this run (ambient loads are not).
        const res = await embed(db, { rootDir: repoPath, full: opts.full, allowRepoModelPath: true });
        console.log(`embedded ${res.embedded}, skipped ${res.skipped} (model ${res.model})`);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (err instanceof SemanticUnavailableError) {
          console.error(`deepindex embed: ${message}`);
          process.exit(0);
        }
        console.error(`deepindex embed: ${message}`);
        process.exit(1);
      } finally {
        db.close();
      }
    });

  const semanticCommand = program
    .command('semantic')
    .description('Semantic search setup and status');

  semanticCommand
    .command('setup')
    .description('Enable semantic search: fetch/validate the model and embed the current index')
    .argument('[repo]', 'path to repository root', '.')
    .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
    .option('--model <model>', 'embedding model: minilm | bge')
    .option('--model-path <dir>', 'local model directory (no download, no checksum verification)')
    .option('--full', 'force re-embedding of every doc', false)
    .action(
      async (
        repo: string,
        opts: { db: string; model?: string; modelPath?: string; full: boolean }
      ) => {
        emitCommandResult(
          await semanticSetup({
            repoPath: repo,
            dbPath: opts.db,
            model: opts.model,
            modelPath: opts.modelPath,
            full: opts.full,
          })
        );
      }
    );

  semanticCommand
    .command('status')
    .description('Report the semantic state, model, cache and vector coverage (exit 0 always)')
    .argument('[repo]', 'path to repository root', '.')
    .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
    .option('--json', 'emit JSON to stdout', false)
    .action((repo: string, opts: { db: string; json: boolean }) => {
      emitCommandResult(semanticStatus({ repoPath: repo, dbPath: opts.db, json: opts.json }));
    });

  for (const [name, enabled] of [['on', true], ['off', false]] as const) {
    semanticCommand
      .command(name)
      .description(`${enabled ? 'Enable' : 'Disable'} semantic search in .deepindex.toml`)
      .argument('[repo]', 'path to repository root', '.')
      .action((repo: string) => emitCommandResult(semanticSetEnabled(repo, enabled)));
  }

  program
    .command('search')
    .description('Search the knowledge graph (hybrid when vectors are ready; lexical fallback)')
    .argument('<query>', 'search query')
    .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
    .option('--limit <n>', 'number of results', '10')
    .option('--lexical', 'force lexical search (no vectors)', false)
    .addOption(
      new Option('--mode <mode>', 'removed in 0.4.0: search is hybrid by default; use --lexical').hideHelp()
    )
    .addOption(
      new Option('--semantic', 'removed in 0.4.0: search is hybrid by default').hideHelp()
    )
    .option('--json', 'emit JSON to stdout', false)
    .action(async (query: string, opts: { db: string; limit: string; lexical: boolean; semantic?: boolean; mode?: string; json: boolean }) => {
      // Both flags were removed in 0.4.0. Keeping them as hidden options lets
      // the error name the replacement instead of Commander's generic
      // "unknown option" — a migration note, not a silent acceptance.
      if (opts.mode !== undefined) {
        console.error(
          'deepindex search: --mode was removed in 0.4.0 — search is hybrid by default; use --lexical to force lexical search'
        );
        process.exit(2);
      }
      if (opts.semantic) {
        console.error(
          'deepindex search: --semantic was removed in 0.4.0 — search is hybrid by default (lexical fallback when vectors are unavailable)'
        );
        process.exit(2);
      }
      const dbPath = resolve(opts.db);
      if (!existsSync(dbPath)) {
        console.error(`deepindex search: no index — run \`deepindex index <repo>\` first`);
        process.exit(2);
      }
      const db = initDb(dbPath);
      try {
        const result = await runSearch(db, {
          query,
          limit: opts.limit,
          lexical: opts.lexical,
          json: opts.json,
        });
        if (result.output !== '') console.log(result.output);
        if (result.error !== undefined) console.error(result.error);
        process.exitCode = result.exitCode;
      } finally {
        db.close();
      }
    });

  program
    .command('find')
    .description('Find symbol declarations by name')
    .argument('<query>', 'symbol name or substring')
    .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
    .option('--limit <n>', 'number of results', '20')
    .option('--json', 'emit JSON to stdout', false)
    .action((query: string, opts: { db: string; limit: string; json: boolean }) =>
      withDb('find', opts, (db) =>
        emitCommandResult(runFind(db, { query, limit: opts.limit, json: opts.json }))
      )
    );

  program
    .command('usages')
    .description('Show resolved usages of a symbol')
    .argument('<symbol>', 'symbol name, id, path:name, or Class.method')
    .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
    .option('--limit <n>', 'number of usages', '20')
    .option('--offset <n>', 'rows to skip in each section (usages, callers, callees)', '0')
    .option('--calls-only', 'only call/new/jsx occurrences', false)
    .option('--json', 'emit JSON to stdout', false)
    .action(
      (
        symbol: string,
        opts: { db: string; limit: string; offset: string; callsOnly: boolean; json: boolean }
      ) =>
        withDb('usages', opts, (db) =>
          emitCommandResult(
            runUsages(db, {
              symbol,
              limit: opts.limit,
              offset: opts.offset,
              callsOnly: opts.callsOnly,
              json: opts.json,
            })
          )
        )
    );

  for (const direction of ['callers', 'callees'] as const) {
    program
      .command(direction)
      .description(
        direction === 'callers' ? 'Show direct callers of a symbol' : 'Show direct callees of a symbol'
      )
      .argument('<symbol>', 'symbol name, id, path:name, or Class.method')
      .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
      .option('--limit <n>', 'number of results', '20')
      .option('--offset <n>', 'results to skip', '0')
      .option('--json', 'emit JSON to stdout', false)
      .action(
        (
          symbol: string,
          opts: { db: string; limit: string; offset: string; json: boolean }
        ) =>
          withDb(direction, opts, (db) =>
            emitCommandResult(
              runCall(db, direction, {
                symbol,
                limit: opts.limit,
                offset: opts.offset,
                json: opts.json,
              })
            )
          )
      );
  }

  program
    .command('impact')
    .description('Show the blast radius of a symbol')
    .argument('<symbol>', 'symbol name, id, path:name, or Class.method')
    .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
    .option('--depth <n>', 'transitive caller depth', '3')
    .option('--json', 'emit JSON to stdout', false)
    .action((symbol: string, opts: { db: string; depth: string; json: boolean }) =>
      withDb('impact', opts, (db) =>
        emitCommandResult(runImpact(db, { symbol, depth: opts.depth, json: opts.json }))
      )
    );

  program
    .command('explain')
    .description('Explain a symbol: definitions, usages, impact, risk and history')
    .argument('<symbol>', 'symbol name, id, path:name, or Class.method')
    .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
    .option('--budget <n>', 'token budget for the response', '4000')
    .option('--no-history', 'skip git history')
    .option('--json', 'emit JSON to stdout', false)
    .action(
      (
        symbol: string,
        opts: { db: string; budget: string; history?: boolean; json: boolean }
      ) =>
        withDb('explain', opts, (db) =>
          emitCommandResult(
            runExplain(db, {
              symbol,
              budget: opts.budget,
              history: opts.history,
              json: opts.json,
            })
          )
        )
    );

  program
    .command('history')
    .description('Show file history (--path) or a symbol timeline')
    .argument('<target>', 'symbol name, id, path:name, or file path with --path')
    .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
    .option('--path', 'treat the target as a file path', false)
    .option('--limit <n>', 'number of commits', '50')
    .option('--json', 'emit JSON to stdout', false)
    .action(
      (
        target: string,
        opts: { db: string; path: boolean; limit: string; json: boolean }
      ) =>
        withDb('history', opts, (db) =>
          emitCommandResult(
            runHistory(db, {
              target,
              path: opts.path,
              limit: opts.limit,
              json: opts.json,
            })
          )
        )
    );

  program
    .command('analyze')
    .description(
      'Repository analysis: dead-code, cycles, hotspots, architecture, similar ' +
        '(--offset applies to every kind except architecture, which is not paged)'
    )
    .argument('<kind>', 'dead-code | cycles | hotspots | architecture | similar')
    .argument('[target]', 'symbol target (required for similar)')
    .option('-d, --db <path>', 'SQLite database path', '.deepindex.db')
    .option('--limit <n>', 'number of results', '20')
    .option('--offset <n>', 'results to skip', '0')
    .option('--json', 'emit JSON to stdout', false)
    .action(
      (
        kind: string,
        target: string | undefined,
        opts: { db: string; limit: string; offset: string; json: boolean }
      ) =>
        withDb('analyze', opts, (db) =>
          emitCommandResult(
            runAnalyze(db, {
              kind,
              target,
              limit: opts.limit,
              offset: opts.offset,
              json: opts.json,
            })
          )
        )
    );

  program
    .command('install')
    .description('Onboard a repository: config, gitignore, scripts, harness wiring, first index')
    .option('--harness <name>', 'harness to install (claude-code | codex | opencode | deepseek-harness) — omit for interactive prompt')
    .option('--dry-run', 'report what would change and write nothing', false)
    .option('--no-index', 'skip the initial index and health run')
    .option('--no-scripts', 'do not add the di:* npm scripts')
    .option('--guidance', 'document deepindex in CLAUDE.md/AGENTS.md without asking', false)
    .option('--skip-guidance', 'never document it, and do not ask')
    .option('--semantic', 'enable semantic search and fetch the model even if the config disabled it')
    .option('--no-semantic', 'disable semantic search and never fetch the model')
    .action(
      async (opts: {
        harness?: string;
        dryRun: boolean;
        index: boolean;
        scripts: boolean;
        guidance: boolean;
        skipGuidance?: boolean;
        semantic?: boolean;
      }) => {
        const projectRoot = process.cwd();
        const say = (line: string) => console.log(opts.dryRun ? `[dry-run] ${line}` : line);
        let harnessFailed = false;
        const reportInstall = (result: {
          ok: boolean;
          message: string;
          restartRequired?: boolean;
        }) => {
          // A refused harness write is a failed install, not a successful no-op:
          // report it on stderr and exit non-zero like `mcp install` does.
          if (!result.ok) {
            console.error(`deepindex install: ${result.message}`);
            harnessFailed = true;
            return;
          }
          console.log(result.message);
          // Hooks are read when Claude Code starts; a config written mid-run does nothing until then.
          if (result.restartRequired) console.log('Restart Claude Code for hooks to take effect.');
        };

        // 1. Guard BEFORE anything writes. installClaudeSettings swallows a parse failure and
        //    would replace the whole file, losing whatever the user had in it.
        const guard = guardClaudeSettings(projectRoot);
        for (const warning of guard.warnings) console.warn(`deepindex install: ${warning}`);
        if (guard.blocked) {
          console.error(`deepindex install: ${guard.message}`);
          process.exit(1);
        }

        if (opts.harness) {
          const valid: Harness[] = ['claude-code', 'codex', 'opencode', 'deepseek-harness'];
          if (!valid.includes(opts.harness as Harness)) {
            console.error(`deepindex install: unknown harness: ${opts.harness} (expected ${valid.join(' | ')})`);
            process.exit(2);
          }
        }

        // 2. Back up everything install may rewrite, before it rewrites it.
        const targets = existingTargets(projectRoot);
        const backupDir = backupFiles(projectRoot, targets, opts.dryRun);
        if (backupDir) {
          say(`backed up ${targets.length} file(s) -> ${relative(projectRoot, backupDir)}/`);
        }

        // 3. Harness wiring — the part install always did.
        if (opts.dryRun) {
          say(`would install the ${opts.harness ?? 'selected'} harness wiring`);
        } else if (opts.harness) {
          reportInstall(installHarness(projectRoot, opts.harness as Harness, { backup: false }));
        } else {
          const results = await installInteractive(projectRoot);
          for (const r of results) reportInstall(r);
        }
        // Stop before the repo envelope and the index run: the wiring the user
        // asked for was refused, and a zero exit would hide that.
        if (harnessFailed) process.exit(1);

        // 4. The repo envelope: config, gitignore, npm scripts, optional CLAUDE.md nudge.
        // Ask before touching a file a human owns. --guidance says yes, --skip-guidance says
        // no, and a non-interactive run (CI, a pipe) is never asked: it is told how to ask.
        const target = guidanceTarget(projectRoot, opts.harness);
        let wantsGuidance = false;
        if (opts.guidance) wantsGuidance = true;
        else if (!opts.skipGuidance) {
          const asked = await askGuidance(target);
          wantsGuidance = asked === true;
          if (asked === null) {
            console.log(
              `deepindex install: not documenting deepindex in ${target} (no terminal to ask) — re-run with --guidance to add it`
            );
          }
        }

        for (const action of scaffoldRepo(projectRoot, {
          dryRun: opts.dryRun,
          guidance: wantsGuidance ? opts.harness : null,
          scripts: opts.scripts,
        })) {
          say(action);
        }

        // 4b. Semantic bootstrap: default-on config, one opt-out. A TTY fetches
        //     the pinned model once; a pipe stays network-free and says how to.
        const semantic = await bootstrapSemantic(projectRoot, {
          force: opts.semantic === true,
          optOut: opts.semantic === false,
          dryRun: opts.dryRun,
        });
        if (semantic.warning) console.error(semantic.warning);
        else if (semantic.hint) (opts.dryRun ? say(semantic.hint) : console.log(semantic.hint));
        else if (semantic.fetched && !opts.dryRun) {
          console.log('fetched the semantic model');
        }

        // 5. First index + health, so the repository is usable when the command returns.
        if (!opts.index || opts.dryRun) return;
        const db = initDb(join(projectRoot, '.deepindex.db'));
        try {
          const stats = await buildGraph(db, projectRoot);
          try {
            gitIndex(db, projectRoot);
          } catch {
            // Not a git repository: the symbol graph still built, which is the point.
          }
          const health = getHealth(db, { config: loadConfig(projectRoot) });
          console.log(`indexed ${stats.fileCount} files, ${stats.symbolCount} symbols — health ${health.score}`);
          // Only when the model is already available: a failed fetch above
          // already warned once, and this must not add a second hint.
          const embedded = await embedAfterInstall(db, projectRoot);
          if (embedded?.warning) console.error(embedded.warning);
          else if (embedded && embedded.embedded > 0) {
            console.log(`embedded ${embedded.embedded} semantic docs`);
          }
        } catch (err) {
          if (err instanceof RootMismatchError) {
            console.error(err.message);
            process.exit(2);
          }
          const message = err instanceof Error ? err.message : String(err);
          console.error(`deepindex install: index failed: ${message}`);
        } finally {
          db.close();
        }
      }
    );

  program
    .command('mcp')
    .description('MCP server commands')
    .argument('<subcommand>', 'serve | install')
    .option('-d, --db <path>', 'SQLite database path (mcp serve only)', '.deepindex.db')
    .action(async (subcommand: string, opts: { db: string }) => {
      if (subcommand === 'install') {
        const r = installClaudeSettings(process.cwd());
        if (r.refused) {
          console.error(`deepindex mcp install: ${r.refused}`);
          process.exit(1);
        }
        console.log(`installed MCP + hooks into ${r.path} (mcp: ${r.mcpAdded}, hooks: ${r.hooksAdded})`);
        return;
      }
      if (subcommand !== 'serve') {
        console.error(`deepindex mcp: unknown subcommand: ${subcommand} (expected serve | install)`);
        process.exit(2);
      }
      const dbPath = resolve(opts.db);
      if (!existsSync(dbPath)) {
        console.error(`deepindex mcp serve: no index — run \`deepindex index <repo>\` first`);
        process.exit(2);
      }
      const db = initDb(dbPath);
      try {
        await serveMcp(db);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        console.error(`deepindex mcp serve: ${message}`);
        process.exit(1);
      } finally {
        db.close();
      }
    });

  program
    .command('hook', { hidden: true })
    .description('Claude Code hook entry points')
    .argument(
      '<name>',
      'session-start | user-prompt-submit | pre-tool-use | post-tool-use | session-end'
    )
    .option(
      '-d, --db <path>',
      'SQLite database path (session-start, user-prompt-submit, pre-tool-use)',
      '.deepindex.db'
    )
    .option('--repo <path>', 'repository path', '.')
    .option('--task <text>', 'task text (user-prompt-submit)')
    .option('--tool <name>', 'tool name (post-tool-use)')
    .option('--session <id>', 'session id')
    .option('--summary <text>', 'session summary (session-end)')
    .action(async (name: string, opts: { db: string; repo: string; task?: string; tool?: string; session?: string; summary?: string }) => {
      const repo = resolve(opts.repo);
      let result: { ok: boolean; message: string };
      switch (name) {
        case 'session-start':
          result = await sessionStart(repo, opts.db);
          break;
        case 'user-prompt-submit': {
          // The installed command passes no prompt argv; Claude Code delivers
          // it on stdin. Explicit flags win (the OpenCode plugin uses argv).
          const payload = opts.task === undefined ? await readHookPayload() : {};
          result = await userPromptSubmit(opts.task ?? payload.prompt ?? '', repo, opts.db);
          break;
        }
        case 'post-tool-use': {
          // Read stdin when EITHER flag is missing: `--tool` alone must not drop
          // the session id (and `--session` alone must not drop the tool name).
          const payload =
            opts.tool === undefined || opts.session === undefined
              ? await readHookPayload()
              : {};
          result = postToolUse(
            opts.tool ?? payload.toolName ?? '',
            opts.session ?? payload.sessionId ?? 'unknown',
            join(repo, '.deepindex')
          );
          break;
        }
        case 'pre-tool-use': {
          // Advisory gate: reads the tool call from stdin, never fails a tool.
          // The function itself is total (silent on every error), and this verb
          // exits 0 even when nothing is printed.
          const gate = preToolUse(await readHookPayload(), repo, { dbPath: opts.db });
          if (gate.message) console.log(gate.message);
          return;
        }
        case 'session-end': {
          // Claude Code passes the session context on stdin; the installed
          // command has no session id of its own. Explicit flags win (the
          // OpenCode plugin drives the same verb through argv).
          const payload = await readHookPayload();
          const sessionId = opts.session ?? payload.sessionId;
          if (!sessionId) return; // no session id -> nothing to write, exit 0
          result = sessionEnd(
            sessionId,
            opts.summary ?? payload.summary ?? '',
            join(repo, '.deepindex')
          );
          break;
        }
        default:
          console.error(`deepindex hook: unknown hook: ${name}`);
          process.exit(2);
      }
      if (result.ok) {
        // A silent hook (no store, nothing useful to say) prints nothing at all
        // rather than a blank line; Claude Code treats an empty event value as
        // a hook error in some surfaces.
        if (result.message) console.log(result.message);
      } else {
        console.error(`deepindex hook ${name}: ${result.message}`);
        process.exit(1);
      }
    });

program.addHelpText('after', `
Additional advanced commands (hidden from this list) are available:
  data-flow:   build-graph, list-tables, find-table-usage, summarize-graph,
               analyze-impact, check-parallel-storage
  requirements: sync-requirements, check-req-coverage
  internal:    git-index, git-sync, hook
See docs/USAGE.md 'Advanced commands' for how to use them.`);

// Bare invocation (the typical npx one-shot entry): print help to stdout and
// exit 0. Commander's default is help-on-stderr + exit 1, which reads as
// "did nothing" in stderr-swallowing contexts. Handled BEFORE parseAsync so
// commander's own routing — including the unknown-command error path —
// stays completely untouched.
if (process.argv.slice(2).length === 0) {
  program.help(); // stdout, exit 0
}

program.parseAsync(process.argv).catch((err) => {
  // A store written by a newer deepindex is not a crash: the user has to choose a newer
  // binary or a different --db. Exit 2 is the CLI's "cannot use this store" code.
  if (err instanceof StoreVersionError) {
    console.error(`deepindex: ${err.message}`);
    process.exit(2);
  }
  console.error(err);
  process.exit(1);
});
