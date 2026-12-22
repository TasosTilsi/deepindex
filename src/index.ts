// DeepIndex public API entry point.
export { initDb, getDb } from './graph/db.js';
export { buildGraph } from './graph/build.js';
export {
  findSymbols,
  resolveSymbolTarget,
  symbolContext,
  callers,
  callees,
  callPath,
  type FindSymbolsOptions,
  type SymbolContextOptions,
  type CallPageOptions,
  type CallPathOptions,
} from './graph/query.js';
export {
  impact,
  testsFor,
  deadCode,
  findCycles,
  hotspots,
  architecture,
  coChange,
  similarSymbols,
  type ImpactOptions,
  type TestsForOptions,
  type DeadCodeOptions,
  type FindCyclesOptions,
  type ListOptions,
  type ArchitectureOptions,
  type CoChangeOptions,
  type SimilarSymbolsOptions,
} from './graph/analysis.js';
export { symbolHistory, fileHistory } from './git/history.js';
export {
  explain,
  type ExplainOptions,
  type ExplainAmbiguity,
  type ExplainOutcome,
} from './explain.js';
export { recall, recallHybrid, type RecallOptions } from './recall.js';
export { fingerprint } from './fingerprint.js';
export { cacheSet, cacheGet, cacheDelete, cacheStats } from './cache.js';
export {
  loadConfig,
  getHealth,
  recordSignal,
  getSignals,
  clearSignals,
  normaliseSignalPairs,
  DEFAULT_HEALTH_CONFIG,
  DEFAULT_ISSUE_LIMIT,
} from './health.js';
export { tokenize, tfidf, retrieve, DEFAULT_TOP_K } from './retrieve.js';
export {
  normalizeRequirements,
  htmlToText,
  mapExternalStatus,
  type RequirementFormat,
  type NormalizeReport,
} from './requirements/sources.js';
export { upsertRequirements, type Requirement } from './requirements/sync.js';
export { readVersion, npxArgs, npxCommand } from './version.js';
export {
  repair,
  stage1Rebuild,
  stage2CacheInvalidate,
  stage3GitHistory,
  stage4LLM,
  OpenAICompatibleClient,
  repairCacheKey,
  REPAIR_CACHE_PREFIX,
} from './repair.js';
export { parseVitestJson, parseEslintJson, parseCoverageJson, parseJunitXml } from './reflect.js';
export {
  createWatcher,
  type WatcherOptions,
  type WatcherHandle,
} from './watcher.js';
export { serve, type ServeOptions, type ServeHandle } from './serve.js';
export {
  apiOverview,
  apiEntities,
  apiDataflow,
  apiSearch,
  apiSymbols,
  apiProjects,
  apiHealth,
  apiCommits,
  apiRelations,
  apiEntity,
  apiActivity,
  handleApi,
  type RelationEntry,
  type ActivityWeek,
} from './dashboard/api.js';
export {
  loadRegistry,
  saveRegistry,
  registerProject,
  listProjects,
  getProject,
  defaultRegistryPath,
  type ProjectEntry,
  type Registry,
} from './registry.js';
export {
  adaptClaudeCode,
  type AdapterResult,
  type AdaptOptions,
  type AdapterSymbol,
  type AdapterTopFile,
  type AdapterNeighborhood,
} from './adapter-claude-code.js';
export {
  walkCommits,
  fetchDiff,
  fetchFilesChanged,
  batchCommits,
  type CommitRecord,
} from './git/walker.js';
export {
  extractDeterministic,
  extractLLMBatch,
  deriveRelationships,
  classifyType,
  deriveName,
  entityId,
  uuid5,
  ENTITY_TYPES,
  type EntityType,
  type EntityRecord,
  type RelationshipRecord,
  type ExtractionResult,
} from './git/extract.js';
export { sanitizeDiff, shannonEntropy } from './git/sanitize.js';
export { gitIndex, gitSync, syncSafe, deriveCommitType, type IndexResult } from './git/indexer.js';
export {
  searchEntities,
  getRelated,
  getRelatedRecursive,
  ftsQuery,
  type SearchHit,
  type RelatedEntity,
} from './git/search.js';
export { createMcpServer, serveMcp } from './mcp/server.js';
export {
  buildCorpus,
  moduleCards,
  markdownChunks,
  type SemanticDoc,
} from './semantic/knowledge.js';
export {
  embed,
  embedStatus,
  stalenessScan,
  autoEmbedStep,
  type EmbedResult,
  type EmbedStatusPayload,
} from './semantic/embed.js';
export {
  ensureVecTables,
  vecSearch,
  deleteVecRow,
  EMBEDDING_DIM,
  type VecTable,
} from './semantic/vec.js';
export {
  loadSemanticConfig,
  loadHooksConfig,
  type SemanticConfig,
  type HooksConfig,
  DEFAULT_SEMANTIC_CONFIG,
} from './semantic/config.js';
export {
  resolveModelName,
  resolveModelRevision,
  hasCachedModel,
  modelCacheDir,
  modelMarkerPath,
  readModelMarker,
  fetchModel,
  loadRealEmbedder,
  getEmbedder,
  FETCH_MODEL_COMMAND,
  MODEL_CONFIGS,
  type Embedder,
  type ModelConfig,
  type ModelMarker,
  type ModelTreeFile,
  SemanticUnavailableError,
} from './semantic/embedder.js';
export {
  hybridSearch,
  rrfFuse,
  type HybridHit,
  type HitKind,
  type HitSource,
} from './semantic/search-hybrid.js';
export {
  searchKnowledge,
  getEntity,
  getBacklinks,
  getDecisions,
  getBugs,
  getPatterns,
} from './mcp/tools.js';
export { installClaudeSettings } from './mcp/install.js';
export {
  installCodex,
  installOpenCode,
  installDsh,
  defaultDshConfigPath,
  installHarness,
  installInteractive,
  type Harness,
  type InstallResult,
} from './install.js';
export { sessionStart } from './hooks/session-start.js';
export { userPromptSubmit } from './hooks/user-prompt-submit.js';
export { preToolUse } from './hooks/pre-tool-use.js';
export { postToolUse } from './hooks/post-tool-use.js';
export { sessionEnd } from './hooks/session-end.js';
export type {
  Fingerprint,
  CacheStats,
  Symbol,
  File,
  Import,
  Edge,
  HealthDims,
  HealthReport,
  HealthIssue,
  HealthConfig,
  RetrieveHit,
  RetrieveSymbol,
  RepairStageResult,
  RepairCost,
  SymbolDef,
  ReferenceKind,
  ResolutionConfidence,
  Page,
  UsageHit,
  CallHit,
  SymbolContext,
  ImpactReport,
  TestHit,
  DeadSymbol,
  CycleReport,
  Hotspot,
  ArchitectureReport,
  CoChangeHit,
  SimilarSymbol,
  SymbolCommit,
  SymbolHistory,
  EntitySummary,
  ExplainResult,
  TargetResolution,
  CommitEntry,
  CommitEntity,
} from './types.js';
